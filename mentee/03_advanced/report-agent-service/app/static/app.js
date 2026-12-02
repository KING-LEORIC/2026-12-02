"use strict";
// [준비] index.html의 id와 연결한다. defer로 HTML Parsing 후 실행되므로 form을 참조할 수 있다.
const $ = id => document.getElementById(id);
const form = $("ask-form");
const send = $("send");
let pending = false;
class UiError extends Error {} // 직접 정의한 안전한 사용자 안내

const STATES = {
  completed: "업무 완료",
  insufficient_evidence: "조건에 맞는 결과 또는 근거가 부족합니다.",
  incomplete: "전체 업무를 완료하지 못했습니다. 확인된 결과만 표시합니다."
};
const SQL_TOOLS = ["lookup_status", "search_by_title", "get_report_detail", "count_reports_by_category"];
const TOOLS = ["rag_search", ...SQL_TOOLS];
const CATEGORIES = ["EXPERIMENT", "DAILY_WORK", "RESEARCH_PLAN", "DATA_PROCESSING", "PROMPT", "MEETING"];
const ERROR_MESSAGES = {
  VALIDATION_ERROR: "질문·보고서 ID·검색 조건을 확인하세요.",
  DB_UNAVAILABLE: "서버의 DB 연결 및 권한을 확인하세요.",
  GPU_UNAVAILABLE: "서버의 CUDA 환경을 확인하세요.",
  EMBEDDING_UNAVAILABLE: "Embedding 모델 또는 유효 Vector를 확인하세요.",
  RERANKER_UNAVAILABLE: "Reranker 모델 및 GPU 환경을 확인하세요.",
  LLM_UNAVAILABLE: "서버의 LLM 설정·인증·요청 제한을 확인하세요.",
  LLM_TIMEOUT: "LLM 응답 시간 제한을 초과했습니다.",
  EXECUTION_LIMIT: "서버 실행 상한을 초과했습니다.",
  OUTPUT_CONTRACT_ERROR: "모델 출력 검증에 실패했습니다.",
  TOOL_CONTRACT_ERROR: "Tool 실행 결과 검증에 실패했습니다.",
  CONFIG_INVALID: "서버 환경설정을 확인하세요.",
  NOT_IMPLEMENTED: "서버의 TODO 구현 상태를 확인하세요.",
  INTERNAL_ERROR: "서버 내부 처리 오류입니다.",
  DB_SCHEMA_MISMATCH: "기존 DB 구조와 ERD의 일치 여부를 확인하세요.",
  REPORT_NOT_FOUND: "보고서를 찾을 수 없습니다.",
  REPORT_CONFLICT: "다른 변경이 반영되었습니다. 다시 조회 후 수행하세요.",
  WRITE_SCOPE_DENIED: "현재 프로젝트의 실습 보고서만 변경할 수 있습니다."
};

// [UI State] data-state는 styles.css의 상태 Selector와 연결된다. 화면 상태와 HTTP/업무 상태는 별개이다.
function setNotice(state, message) {
  $("notice").dataset.state = state; // CSS가 상태에 따라 색을 선택
  $("notice").textContent = message;
}
// [요청 전후] 입력과 전송 버튼을 함께 잠근다. 현재 화면의 중복 제출만 막는다. finally에서 복구한다.
function setPending(value) {
  pending = value;
  send.disabled = value;
  $("question").disabled = value;
  $("category").disabled = value;
  $("ai-mode").disabled = value;
  $("example-count").disabled = value;
  send.textContent = value ? "처리 중..." : "전송";
  form.setAttribute("aria-busy", String(value));
}
// [요청 경계] 새 요청/실패 때 이전 결과를 지워 다른 Request의 답변이 남지 않게 한다.
function clearResult() {
  $("result").hidden = true;
  for (const id of ["answer", "sources", "trace", "tool-results", "meta"]) {
    $(id).replaceChildren(); // 이전 요청의 결과를 제거
  }
}
// [안전한 표시] DB·모델 문자열은 신뢰할 수 없는 데이터이다. textContent는 문자열을 HTML로 실행하지 않는다.
// ??는 null/undefined만 대체하므로 0건과 false도 그대로 표시한다.
function appendText(parent, tag, value, className = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = String(value ?? "—"); // 데이터는 HTML로 해석하지 않음
  parent.append(node);
  return node;
}
// [SQL 데이터 표시] headers와 rows를 실제 DOM 노드로 변환한다. HTML 문자열 연결 대신 안전한 노드 생성.
function addTable(parent, headers, rows) {
  const wrap = document.createElement("div");
  wrap.className = "table-wrap";
  const table = document.createElement("table");
  const head = table.createTHead().insertRow();
  for (const header of headers) appendText(head, "th", header);
  const body = table.createTBody();
  for (const values of rows) {
    const tr = body.insertRow();
    for (const value of values) appendText(tr, "td", value);
  }
  wrap.append(table);
  parent.append(wrap);
}

// UI에서 읽는 필드의 구조만 검사한다. 업무 완료/Citation은 서버가 판정한다.
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = value => typeof value === "string";
const isCategory = value => CATEGORIES.includes(value);
function requireShape(ok) {
  if (!ok) throw new UiError("서버 응답 형식이 Agent API 계약과 다릅니다.");
}
// [숫자 계약] PostgreSQL BIGINT는 JS Number의 안전 정수보다 클 수 있다. 반올림된 ID를 정상 표시하지 않는다.
function requireInteger(value, minimum = 1) {
  requireShape(Number.isInteger(value) && value >= minimum);
  if (!Number.isSafeInteger(value)) {
    throw new UiError("정수 값의 정확한 표시를 보장할 수 없습니다.");
  }
}
function checkTitleRow(row) {
  requireShape(isRecord(row) && isText(row.title) && isCategory(row.category_code));
  requireInteger(row.report_id);
}
// [Input] AskResponse.tool_results[].data. tool 이름별 구조가 다르므로 분기한다.
// Backend(app/schemas/agent.py)의 discriminated union과 대응하며 실제 DB 사실성 검증은 서버의 책임이다.
function checkSqlData(tool, data) {
  requireShape(isRecord(data));
  if (tool === "lookup_status") {
    requireShape(["found", "not_found", "error"].includes(data.status));
    requireInteger(data.report_id);
    if (data.status === "found") {
      requireShape(isCategory(data.category_code) &&
        ["pending", "ready", "failed"].includes(data.index_status) && isText(data.index_status) &&
        typeof data.embedding_fresh === "boolean");
      requireInteger(data.revision);
    }
  } else if (tool === "search_by_title") {
    requireShape(["found", "not_found"].includes(data.status) && isText(data.keyword) &&
      Array.isArray(data.rows) && data.rows.length <= 5 &&
      (data.status === "found") === (data.rows.length > 0));
    data.rows.forEach(checkTitleRow);
  } else if (tool === "get_report_detail") {
    requireShape(["found", "not_found"].includes(data.status));
    requireInteger(data.report_id);
    if (data.status === "found") {
      checkTitleRow(data.row);
      requireInteger(data.row.revision);
      requireShape(data.row.report_id === data.report_id && isText(data.row.content_preview) &&
        Array.from(data.row.content_preview).length <= 3000 && typeof data.row.truncated === "boolean");
    } else requireShape(data.row == null); // 없는 상세 결과에는 row가 없거나 null
  } else if (tool === "count_reports_by_category") {
    requireShape(data.status === "found" && Array.isArray(data.rows) && data.rows.length > 0);
    for (const row of data.rows) {
      requireShape(isRecord(row) && isCategory(row.category_code));
      requireInteger(row.report_count, 0); // 0건도 정상 수치
    }
  }
}
// [HTTP 응답 → DOM] API Response의 필수 표시 필드와 중첩 구조를 확인한다.
// 서버의 Validator·Ledger 검증을 대체하지 않는다. Citation ID 구조 검사와 답변 사실성도 구별한다.
function checkResponse(data) {
  requireShape(isRecord(data) && isText(data.status) && Object.hasOwn(STATES, data.status) &&
    isText(data.answer) && isText(data.request_id) && Number.isFinite(data.latency_ms) && data.latency_ms >= 0 &&
    [data.sources, data.tool_trace, data.tool_results].every(Array.isArray) &&
    isRecord(data.validation) && typeof data.validation.citations_match_context === "boolean" &&
    typeof data.validation.required_tools_observed === "boolean");
  for (const source of data.sources) {
    checkTitleRow(source);
    requireInteger(source.revision);
    requireShape(isText(source.source_id) && source.source_id === `RPT-${source.report_id}`);
  }
  for (const trace of data.tool_trace) {
    requireShape(isRecord(trace) && TOOLS.includes(trace.tool) && isText(trace.tool_call_id) &&
      ["found", "not_found", "error"].includes(trace.status));
  }
  for (const result of data.tool_results) {
    requireShape(isRecord(result) && SQL_TOOLS.includes(result.tool) && isText(result.tool_call_id));
    checkSqlData(result.tool, result.data);
  }
}

// [STEP 3] Form에서 만든 payload → 같은 Origin의 POST /api/v1/agent/ask.
// app/api/agent.py → Runtime.agent.ask → app/agent.py → 등록 Tool → Validator.
// Model/GPU/SQL은 Python Backend가 실행한다. Browser는 DB/LLM Key에 접근하지 않는다.
// Output: 실제 HTTP 2xx + JSON + 표시 계약 검사 완료 데이터. 실패하면 UiError.
async function requestJSON(url, method="GET", payload) {
  // TODO D33-UI-01: fetch(url, options), JSON.stringify, HTTP 상태/JSON 오류 확인.
  // docs/API_CONTRACT.md와 prompts/build.md의 요구사항을 AI Tool에 제공하세요.
  let response;
  try {
    const options={method,headers:{"Accept":"application/json"}};
    if(payload!==undefined){options.headers["Content-Type"]="application/json";options.body=JSON.stringify(payload);}
    response=await fetch(url,options);
  } catch {throw new UiError("HTTP 응답을 받지 못했습니다. 서버·네트워크를 확인하세요. 저장/삭제는 자동 재시도하지 않습니다.");}
  $("mode").textContent=response.headers.get("X-Day33-Mode")==="fixture"?"FIXTURE · 실제 DB/GPU/LLM 호출 없음":"LIVE HTTP · 로컬 FastAPI";
  let data;
  try{data=await response.json();}
  catch(error){if(response.ok)throw new UiError(error instanceof SyntaxError?"서버 응답이 올바른 JSON이 아닙니다.":"응답 Body를 읽지 못했습니다.");data=null;}
  if(!response.ok){
    const code=data?.error?.code;
    const known=typeof code==="string"&&Object.hasOwn(ERROR_MESSAGES,code);
    const reason=data?.error?.details?.reason;
    const safeReasons=['agent_citation','rag_citation','rag_status_rule','invalid_model_json','report_schema_mismatch','report_write_scope','revision_conflict','category_immutable','index_not_fresh','origin_mismatch','report_missing','fixture_question','report_title'];
    throw new UiError(`HTTP ${response.status} · ${known?code+' · '+ERROR_MESSAGES[code]:'서버 응답 오류입니다.'}${safeReasons.includes(reason)?' ('+reason+')':''}`);
  }
  return data;
  // throw new UiError("실습 05: requestJSON()을 구현하세요.");
}

function askEndpoint(mode){
  // TODO D33-UI-03: Direct RAG와 Agent의 실제 API 경로를 반환하세요.
  return mode === "rag" ? "/api/v1/rag/ask" : "/api/v1/agent/ask";
  // throw new UiError("실습 06: askEndpoint()를 구현하세요.");
}

function checkDirectResponse(data){
  requireShape(isRecord(data)&&["completed","insufficient_evidence"].includes(data.status)&&isText(data.answer)&&
    isText(data.request_id)&&Number.isFinite(data.latency_ms)&&data.latency_ms>=0&&Array.isArray(data.sources));
  for(const source of data.sources){checkTitleRow(source);requireInteger(source.revision);requireShape(source.source_id===`RPT-${source.report_id}`);}
}
async function fetchAgent(payload, mode){
  const data=await requestJSON(askEndpoint(mode),"POST",payload);
  if(mode==="rag")checkDirectResponse(data);else checkResponse(data);
  return data;
}

// [RAG] Source ID, title, category, revision을 응답에서 직접 표시한다. SQL 업무의 빈 sources는 정상이다.
function renderSources(sources) {
  const parent = $("sources");
  if (!sources.length) appendText(parent, "p", "반환된 RAG 출처 없음");
  else addTable(parent, ["Source ID", "제목", "Category", "Revision"],
    sources.map(s => [s.source_id, s.title, s.category_code, s.revision]));
}
// [Trace] 검증된 실행 요약이며 실시간 진행률이나 모든 모델 요청의 로그가 아니다.
function renderTrace(trace) {
  const parent = $("trace");
  if (!trace.length) appendText(parent, "p", "검증된 Tool 실행 기록 없음");
  else addTable(parent, ["Tool", "결과 상태", "Tool Call ID"],
    trace.map(t => [t.tool, t.status, t.tool_call_id]));
}
// [SQL] tool_call_id로 실행 기록과 대응. Tool의 found/not_found/error와 전체 업무 status는 별개.
// 조회값은 answer 문자열에서 추측하지 않고 tool_results의 실제 구조를 사용한다.
function renderToolResults(results) {
  const parent = $("tool-results");
  if (!results.length) appendText(parent, "p", "구조화된 SQL 결과 없음");
  for (const item of results) {
    const d = item.data;
    const section = appendText(parent, "section", "", "tool-result");
    appendText(section, "h3", `${item.tool} · ${d.status}`);
    appendText(section, "p", `Call ID: ${item.tool_call_id}`, "hint");
    if (d.status !== "found") {
      appendText(section, "p", "조회 결과 없음 또는 업무 실패");
      continue;
    }
    // tool에 따라 data의 구조가 다르다 (Day32 discriminated union).
    switch (item.tool) {
      case "lookup_status":
        addTable(section, ["보고서 ID", "Category", "Index status", "Revision", "Embedding fresh"],
          [[d.report_id, d.category_code, d.index_status, d.revision, d.embedding_fresh]]);
        break;
      case "search_by_title":
        appendText(section, "p", `검색어: ${d.keyword} · 반환 ${d.rows.length}건 (최대 5건)`);
        addTable(section, ["보고서 ID", "제목", "Category"],
          d.rows.map(r => [r.report_id, r.title, r.category_code]));
        break;
      case "get_report_detail":
        appendText(section, "p", `${d.row.report_id} · ${d.row.title}`);
        appendText(section, "p", `${d.row.category_code} · Revision ${d.row.revision}`, "hint");
        appendText(section, "p", d.row.content_preview, "multiline");
        appendText(section, "p", d.row.truncated ? "본문 Preview (3,000자 제한으로 잘림)" : "본문 Preview (길이 제한에 의한 잘림 없음)", "hint");
        break;
      case "count_reports_by_category":
        addTable(section, ["Category", "등록 건수"],
          d.rows.map(r => [r.category_code, r.report_count]));
        break;
    }
  }
}
// [STEP 5] 검증된 JSON → answer, Sources, Trace, SQL 영역 및 상태 표시.
// 서버 Meter와 Browser 요청·파싱·검사 시간은 측정 범위가 다르다. 전체 rendering 완료 시간은 아니다.
function renderResult(data, elapsed, mode) {
  $("answer").textContent = data.answer;
  renderSources(data.sources);
  if(mode==="rag"){appendText($("trace"),"p","Direct RAG는 Agent Tool을 호출하지 않습니다.");appendText($("tool-results"),"p","해당 없음");}
  else {renderTrace(data.tool_trace);renderToolResults(data.tool_results);}
  $("meta").textContent = `Request ID: ${data.request_id}\n` +
    `업무 상태: ${data.status} · 서버 Meter: ${data.latency_ms.toFixed(1)} ms · Browser 요청·파싱·검사: ${elapsed.toFixed(1)} ms\n` +
    (mode==="rag"?"Direct RAG · 서버의 출처 검증 적용":`Citation ID 검사: ${data.validation.citations_match_context} · 필수 Tool 실행 확인: ${data.validation.required_tools_observed}`);
  $("result").hidden = false;
  setNotice(data.status, STATES[data.status]);
}

// [STEP 1] form submit이 전체 실행의 진입점이다. index.html의 type=submit과 연결.
// 성공/실패 공통 정리는 finally, 에러 원문은 노출하지 않는다.
form.addEventListener("submit", async event => {
  event.preventDefault(); // 브라우저의 기본 폼 제출/페이지 이동 방지
  if (pending) return; // 같은 화면의 중복 제출 방지
  clearResult();
  // [STEP 2] UI 값 → AskRequest(question, category_code). 전체 선택은 null.
  const question = $("question").value.trim();
  const category = $("category").value || null;
  // JS의 UTF-16 length 대신 코드포인트 수를 사용해 Python의 길이 계약에 가깝게 검사한다. 서버 검증은 항상 별도.
  const mode=$("ai-mode").value;
  const maximum=mode==="rag"?300:1000;
  const length = Array.from(question).length;
  if (length < 5 || length > maximum) {
    setNotice("error", `질문은 공백 제거 후 5~${maximum}자여야 합니다.`);
    return;
  }
  // 실제 API 요청 전에 잠금. 서버 전체 동시성 정책이나 취소/Deadline 구현은 아니다.
  setPending(true);
  setNotice("loading", "AI 서버가 업무를 처리하고 있습니다.");
  const start = performance.now();
  try {
    const data = await fetchAgent({ question, category_code: category },mode);
    // Backend 결과는 검증 뒤 DOM으로 전달. SQL 부분 결과를 완료로 바꾸지 않는다.
    renderResult(data, performance.now() - start,mode);
  } catch (error) {
    clearResult();
    // 예외 원문/stack/응답 HTML을 표시하지 않는다. 직접 정의한 Error만 전달한다.
    const safe = error instanceof UiError;
    setNotice("error", safe ? error.message : "응답 표시 중 오류가 발생했습니다.");
  } finally {
    // [STEP 6] 성공/실패 모두 다음 독립 요청을 받을 수 있도록 복구한다.
    setPending(false); // 성공/실패 모두 입력을 다시 허용
  }
});

// [D33-05] 일반 CRUD 화면. Browser는 SQL을 실행하지 않고 검증된 REST API를 호출한다.
const CATEGORY_NAMES={EXPERIMENT:'실험보고서',DAILY_WORK:'일일업무보고서',RESEARCH_PLAN:'연구계획서',DATA_PROCESSING:'데이터처리보고서',PROMPT:'프롬프트보고서',MEETING:'회의록'};
const DETAIL_FIELDS={
  EXPERIMENT:[['experiment_date','실험일','date'],['hypothesis','가설','text'],['result_summary','실험 결과','text']],
  DAILY_WORK:[['work_date','업무일','date'],['progress','진행 내용','text'],['blockers','장애·이슈 (선택)','optional']],
  RESEARCH_PLAN:[['research_goal','연구 목표','text'],['methodology','연구 방법','text'],['target_date','목표일','date']],
  DATA_PROCESSING:[['dataset_name','데이터셋','text'],['processing_steps','처리 절차','text'],['quality_notes','품질 비고 (선택)','optional']],
  PROMPT:[['purpose','목적','text'],['prompt_text','Prompt 원문','text']],
  MEETING:[['meeting_at','회의 시각 (시간대 포함 ISO 8601)','datetime'],['attendees','참석자','text'],['decisions','결정 사항','text']]
};
let page=1, total=0, selected=null, editing=false, reportBusy=false;
const pageSize=20;
function showPanel(id){
  for(const b of document.querySelectorAll('[data-panel]')){
    b.setAttribute('aria-pressed',String(b.dataset.panel===id));
    $(b.dataset.panel).hidden=b.dataset.panel!==id;
  }
}
function reportNotice(state,message){$('report-notice').dataset.state=state;$('report-notice').textContent=message;}
function safeMessage(error){return error instanceof UiError?error.message:'화면 표시 중 오류가 발생했습니다. 서버 터미널과 Network를 확인하세요.';}
function fillCategories(){
  for(const id of ['category','filter-category','draft-category']) for(const code of CATEGORIES){
    const option=document.createElement('option');option.value=code;option.textContent=CATEGORY_NAMES[code];$(id).append(option);
  }
}
function setReportBusy(busy){
  reportBusy=busy;
  // 현재 페이지 중복 요청을 방지한다. 서버의 revision 검사가 최종 기준이다.
  for(const node of $('reports-panel').querySelectorAll('button, input, select, textarea'))node.disabled=busy;
  if(!busy){
    $('prev-page').disabled=page<=1;$('next-page').disabled=page*pageSize>=total;
    $('draft-category').disabled=editing;
    for(const id of ['edit-report','index-report','delete-report']) $(id).disabled=!selected?.editable;
  }
}
async function reportAction(message,work){
  if(reportBusy)return;
  setReportBusy(true);reportNotice('loading',message);
  try{await work();}
  catch(error){reportNotice('error',safeMessage(error));}
  finally{setReportBusy(false);}
}
function checkReportRow(row){
  requireShape(isRecord(row)&&isText(row.title)&&isCategory(row.category_code)&&
    ['pending','ready','failed'].includes(row.index_status)&&typeof row.embedding_fresh==='boolean'&&typeof row.editable==='boolean');
  requireInteger(row.report_id);requireInteger(row.revision);
}
function checkReportDetail(row){
  checkReportRow(row);
  requireShape(isText(row.author)&&isText(row.content)&&isText(row.overview)&&isRecord(row.details)&&
    DETAIL_FIELDS[row.category_code].every(([key])=>isText(row.details[key])));
  if(row.category_code==='PROMPT')requireInteger(row.active_version_no);
}
async function refreshList(){
  const params=new URLSearchParams({page:String(page),page_size:String(pageSize)});
  if($('filter-category').value)params.set('category_code',$('filter-category').value);
  if($('keyword').value.trim())params.set('keyword',$('keyword').value.trim());
  const list=await requestJSON('/api/v1/reports?'+params);
  requireShape(isRecord(list)&&Array.isArray(list.rows));requireInteger(list.total,0);
  list.rows.forEach(checkReportRow);total=list.total;
  if(page>1 && !list.rows.length){page=1;return refreshList();}
  const rows=$('report-rows');rows.replaceChildren();
  for(const r of list.rows){
    const tr=rows.insertRow();
    for(const value of [r.report_id,r.title,CATEGORY_NAMES[r.category_code],r.revision,`${r.index_status} / ${r.embedding_fresh}`])appendText(tr,'td',value);
    const cell=tr.insertCell();const b=appendText(cell,'button','보기','secondary');b.type='button';b.addEventListener('click',()=>reportAction('상세 조회 중...',async()=>{await showDetail(r.report_id);reportNotice('idle','보고서를 조회했습니다.');}));
  }
  if(!list.rows.length){const c=rows.insertRow().insertCell();c.colSpan=6;c.textContent='조회 결과가 없습니다.';}
  $('page-info').textContent=`${page} 페이지 · ${total}건`;
  const summary=await requestJSON('/api/v1/reports/summary');
  requireShape(isRecord(summary)&&Array.isArray(summary.rows));
  const target=$('summary');target.replaceChildren();
  for(const r of summary.rows){
    requireShape(isCategory(r.category_code));requireInteger(r.report_count,0);requireInteger(r.fresh_count,0);
    const tile=appendText(target,'article','');appendText(tile,'span',CATEGORY_NAMES[r.category_code]);appendText(tile,'strong',`${r.report_count}건`);appendText(tile,'small',`검색 가능 ${r.fresh_count}건`);
  }
}
function renderDetail(r){
  checkReportDetail(r);selected=r;editing=false;$('editor').hidden=true;$('detail').hidden=false;
  $('detail-title').textContent=`${r.report_id} · ${r.title}`;
  $('detail-meta').textContent=`${CATEGORY_NAMES[r.category_code]} · 작성자 ${r.author} · Revision ${r.revision} · Index ${r.index_status} · Fresh ${r.embedding_fresh}`+(r.editable?' · 내 실습 보고서':' · 기존 보고서(조회 전용)');
  $('detail-content').textContent=r.content;$('detail-overview').textContent=r.overview;
  const extra=$('detail-extra');extra.replaceChildren();
  for(const [key,label] of DETAIL_FIELDS[r.category_code]){appendText(extra,'h3',label);appendText(extra,'p',r.details[key],'multiline');}
  if(r.active_version_no!=null)appendText(extra,'p',`활성 Prompt 버전: ${r.active_version_no}`,'hint');
  for(const id of ['edit-report','index-report','delete-report'])$(id).disabled=reportBusy||!r.editable;
}
async function showDetail(rid){const r=await requestJSON(`/api/v1/reports/${rid}`);renderDetail(r);$('detail').scrollIntoView({block:'nearest'});}
function renderDraftDetails(category,values={}){
  const container=$('draft-details');container.replaceChildren();
  for(const [key,label,type] of DETAIL_FIELDS[category]){
    const lab=appendText(container,'label',label);
    const input=document.createElement(type==='date'||type==='datetime'?'input':'textarea');
    if(type==='date')input.type='date';
    else if(type==='datetime'){input.type='text';input.placeholder='2026-12-02T09:30:00+09:00';}
    else input.rows=2;
    input.id='field-'+key;input.required=type!=='optional';input.maxLength=20000;input.value=values[key]??'';lab.append(input);
  }
}
function openEditor(row=null){
  editing=!!row;
  if(row&&!row.editable)return;
  $('editor-title').textContent=row?'보고서 수정':'신규 보고서 등록';
  $('draft-category').value=row?.category_code??'DAILY_WORK';$('draft-category').disabled=editing;
  $('author').value=row?.author??'Day33 실습';
  $('title').value=row?.title.replace(/^\[D33-[0-9a-f]{12}\] /,'')??'';
  $('content').value=row?.content??'';$('overview').value=row?.overview??'';
  renderDraftDetails($('draft-category').value,row?.details??{});
  $('detail').hidden=true;$('editor').hidden=false;$('editor').scrollIntoView({block:'nearest'});
}

function collectDraft(){
  // TODO D33-UI-02: 공통 입력과 DETAIL_FIELDS의 유형별 입력을 JSON 객체로 구성하세요.
  // category_code, title, author, content, overview, details를 반환합니다.
  const category_code=$('draft-category').value;
  const details={};for(const [key] of DETAIL_FIELDS[category_code])details[key]=$('field-'+key).value.trim();
  return {category_code,title:$('title').value.trim(),author:$('author').value.trim(),
    content:$('content').value.trim(),overview:$('overview').value.trim(),details};
  // throw new UiError("실습 05: collectDraft()를 구현하세요.");
}

async function refresh(){await refreshList();reportNotice('idle','보고서 목록을 확인했습니다.');}
function initReports(){
  fillCategories();
  for(const b of document.querySelectorAll('[data-panel]'))b.addEventListener('click',()=>showPanel(b.dataset.panel));
  $('refresh').addEventListener('click',()=>reportAction('조회 중...',refresh));
  $('filter-form').addEventListener('submit',e=>{e.preventDefault();if(reportBusy)return;page=1;reportAction('검색 중...',refresh);});
  $('prev-page').addEventListener('click',()=>{if(page>1&&!reportBusy){page--;reportAction('조회 중...',refresh);}});
  $('next-page').addEventListener('click',()=>{if(page*pageSize<total&&!reportBusy){page++;reportAction('조회 중...',refresh);}});
  $('new-report').addEventListener('click',()=>openEditor());
  $('draft-category').addEventListener('change',()=>renderDraftDetails($('draft-category').value));
  $('cancel-edit').addEventListener('click',()=>{$('editor').hidden=true;editing=false;if(selected)renderDetail(selected);});
  $('close-detail').addEventListener('click',()=>{$('detail').hidden=true;$('editor').hidden=true;editing=false;selected=null;});
  $('edit-report').addEventListener('click',()=>openEditor(selected));
  $('report-form').addEventListener('submit',e=>{
    e.preventDefault();if(reportBusy)return;
    reportAction('보고서 저장 중...',async()=>{
      const body=collectDraft();const url=editing?`/api/v1/reports/${selected.report_id}`:'/api/v1/reports';
      if(editing)body.revision=selected.revision;
      const result=await requestJSON(url,editing?'PUT':'POST',body);
      renderDetail(result);reportNotice('idle','저장 완료 · AI 검색에는 인덱싱이 필요합니다.');
      // 저장 성공과 목록 새로고침 실패를 구분한다. 무조건 저장을 재시도하지 않는다.
      try{page=1;await refreshList();}catch(error){reportNotice('error','저장은 완료됐습니다. 목록 조회 실패: '+safeMessage(error));}
    });
  });
  $('index-report').addEventListener('click',()=>{
    if(!selected?.editable)return;
    reportAction('임베딩 생성 중... GPU를 사용합니다.',async()=>{
      const rid=selected.report_id;
      try{const result=await requestJSON(`/api/v1/reports/${rid}/index`,'POST',{revision:selected.revision});renderDetail(result);}
      catch(error){try{await showDetail(rid);}catch{}throw error;}
      reportNotice('idle','인덱싱 완료 · embedding_fresh를 확인하세요.');
      try{await refreshList();}catch(error){reportNotice('error','인덱싱은 완료됐습니다. 목록 조회 실패: '+safeMessage(error));}
    });
  });
  $('delete-report').addEventListener('click',()=>{
    if(!selected?.editable||reportBusy)return;
    if(!window.confirm(`보고서 ${selected.report_id}번을 삭제합니까? 관련 임베딩과 상세 정보도 삭제됩니다.`))return;
    reportAction('삭제 중...',async()=>{
      const result=await requestJSON(`/api/v1/reports/${selected.report_id}?revision=${selected.revision}`,'DELETE');
      requireShape(result.deleted===true&&result.report_id===selected.report_id);
      selected=null;editing=false;$('detail').hidden=true;$('editor').hidden=true;
      reportNotice('idle','삭제 완료');
      try{await refreshList();}catch(error){reportNotice('error','삭제는 완료됐습니다. 목록 조회 실패: '+safeMessage(error));}
    });
  });
  $('ask-report').addEventListener('click',()=>{
    if(!selected||pending)return;
    showPanel('ai-panel');$('category').value=selected.category_code;$('question').value=`보고서 ${selected.report_id}번의 핵심 내용을 알려줘.`;
  });
  $('example-count').addEventListener('click',()=>{if(!pending){$('ai-mode').value='agent';$('category').value='';$('question').value='보고서 유형별 등록 건수를 알려줘.';updateQuestionLabel();}});
  $('ai-mode').addEventListener('change',updateQuestionLabel);
  reportAction('보고서 조회 중...',refresh);
}
function updateQuestionLabel(){ $('question-label').textContent=$('ai-mode').value==='rag'?'질문 (5~300자)':'질문 (5~1,000자)'; }
initReports();
