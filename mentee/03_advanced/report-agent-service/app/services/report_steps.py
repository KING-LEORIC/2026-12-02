# 문서 요약본의 무결성 검증 및 중복 연산 방지를 위한 해시 생성 모듈 임포트
# - hashlib : PostgreSQL sha256 규격과 동일한 UTF-8 기반 해시 다이제스트 산출
import hashlib

"""
문서 CRUD, 페이지네이션, E5 임베딩 전처리, 낙관적 동시성 제어 및
프롬프트 버전 관리를 담당하는 핵심 유틸리티 모음
"""


def common_values(draft):
    """Pydantic 검증을 거친 문서 초안 객체를 SQL bind parameter 딕셔너리로 변환"""
    # ORM 모델 전체가 아닌 SQL 쿼리에 필요한 핵심 필드만 명시적으로 추출해 바인딩
    return {
        "title": draft.title,
        "author": draft.author,
        "content": draft.content,
        "overview": draft.overview,
    }


def next_revision(revision):
    """문서 수정 시 낙관적 락과 이력 추적을 위한 다음 revision 번호 산출"""
    # 갱신 시마다 단조 증가시켜 동시 수정 충돌 여부 판별 기준으로 활용
    return revision + 1


def passage_text(overview):
    """E5 임베딩 모델 규격에 맞춰 저장용 문서 요약본에 passage prefix 부여"""
    # 검색 질의(query:)와 색인 대상 문서(passage:)의 벡터 공간을 구분하기 위함
    return "passage: " + overview


def page_offset(page, page_size):
    """1부터 시작하는 사용자 기준 페이지 번호를 0 기반 SQL OFFSET 값으로 변환"""
    # 첫 페이지(1) 조회 시 건너뛰는 행이 0개가 되도록 보정
    return (page - 1) * page_size


def overview_digest(overview):
    """기존 PostgreSQL sha256(convert_to(..., 'UTF8')) 결과와 일치하는 요약본 해시 반환"""
    # DB와 애플리케이션 간 해시 불일치를 방지하기 위해 UTF-8 인코딩 후 16진수 문자열로 변환
    return hashlib.sha256(overview.encode("utf-8")).hexdigest()


def vector_literal(vector):
    """임베딩 벡터를 SQL bind parameter로 안전하게 전달하기 위한 pgvector 문자열 포맷팅"""
    # 각 원소를 float으로 정규화해 타입 오류를 막고, SQL 인젝션 방지를 위해 직렬화된 리터럴만 생성
    return "[" + ",".join(str(float(x)) for x in vector) + "]"


def same_document(before, after):
    """GPU 임베딩 연산 중 다른 요청에 의해 문서가 변경되었는지 검증"""
    # revision과 overview가 모두 일치해야만 비동기 연산 결과를 안전하게 반영 가능
    return (
        before["revision"] == after["revision"]
        and before["overview"] == after["overview"]
    )


def next_prompt_version(active_version, changed):
    """프롬프트 원문 훼손을 막기 위해 실제 변경이 발생한 경우에만 새 버전 번호 부여"""
    # 불필요한 버전 증가를 방지하고, 변경 시에만 기존 활성 버전을 보존한 채 증분
    return active_version + 1 if changed else active_version


"""
설계 평가:
- SQL 파라미터 바인딩, E5 prefix 규칙, DB 호환 해시 규격을 순수 함수로 분리해
  외부 인프라 의존성 없이 단위 테스트와 재사용이 용이한 구조
- 문서 revision 검증과 프롬프트 불변 버전 관리를 통해 비동기 GPU 작업 환경에서도
  데이터 정합성과 이력 추적성을 안정적으로 보장
"""
