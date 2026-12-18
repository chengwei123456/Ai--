from base64 import b64decode
from binascii import Error as Base64Error
from typing import Literal
from urllib.parse import urlsplit, urlunsplit

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SecretStr,
    field_validator,
    model_validator,
)

from app.project_access import validate_workspace_path


def normalize_provider_url(value: str) -> str:
    """接受完整的 OpenAI 兼容 API 根地址，不接受 URL 内嵌凭证或查询参数。"""
    cleaned = value.strip().rstrip("/")
    try:
        parts = urlsplit(cleaned)
        hostname = parts.hostname
        port = parts.port
        if hostname:
            hostname.encode("idna")
    except (UnicodeError, ValueError) as exc:
        raise ValueError("API 地址格式无效") from exc
    if (
        parts.scheme not in {"http", "https"}
        or not parts.netloc
        or not hostname
        or any(character.isspace() or ord(character) < 33 for character in cleaned)
        or "\\" in parts.netloc
        or parts.username is not None
        or parts.password is not None
        or parts.query
        or parts.fragment
        or (port is not None and not 1 <= port <= 65535)
    ):
        raise ValueError("API 地址必须是 http(s) URL，不能包含账号、密码、查询参数或片段")
    return urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip("/"), "", ""))


class ModelProviderDiscoverRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    base_url: str = Field(min_length=8, max_length=500)
    api_key: SecretStr

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str) -> str:
        return normalize_provider_url(value)

    @field_validator("api_key")
    @classmethod
    def validate_api_key(cls, value: SecretStr) -> SecretStr:
        if not 1 <= len(value.get_secret_value()) <= 4096:
            raise ValueError("API Key 长度必须在 1 到 4096 个字符之间")
        return value


class ModelProviderCreateRequest(ModelProviderDiscoverRequest):
    name: str = Field(min_length=1, max_length=120)
    models: list[str] = Field(default_factory=list, max_length=500)

    @field_validator("name")
    @classmethod
    def trim_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("服务名称不能为空")
        return cleaned


class ModelProviderUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=120)
    base_url: str = Field(min_length=8, max_length=500)
    api_key: SecretStr | None = None
    models: list[str] | None = Field(default=None, max_length=500)

    @field_validator("name")
    @classmethod
    def trim_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("服务名称不能为空")
        return cleaned

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str) -> str:
        return normalize_provider_url(value)

    @field_validator("api_key")
    @classmethod
    def validate_api_key(cls, value: SecretStr | None) -> SecretStr | None:
        if value is not None and not 1 <= len(value.get_secret_value()) <= 4096:
            raise ValueError("API Key 长度必须在 1 到 4096 个字符之间")
        return value


class ModelProviderUrlRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    base_url: str = Field(min_length=8, max_length=500)

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str) -> str:
        return normalize_provider_url(value)


class Position(BaseModel):
    x: float
    y: float


class Node(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=120)
    kind: Literal["start", "agent", "approval", "browser_test", "project_apply", "condition", "retry", "end"]
    position: Position
    config: dict[str, object] = Field(default_factory=dict)


class Edge(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=120)
    source: str = Field(min_length=1, max_length=120)
    port: str = Field(default="next", min_length=1, max_length=40)
    target: str = Field(min_length=1, max_length=120)


class Workflow(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal[1] = 1
    nodes: list[Node] = Field(min_length=2, max_length=100)
    edges: list[Edge] = Field(max_length=300)


class WorkflowSaveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str | None = Field(default=None, max_length=120)
    name: str = Field(default="未命名工作流", min_length=1, max_length=120)
    graph: Workflow


class WorkflowRenameRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=120)


class RunProjectFile(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path: str = Field(min_length=1)
    content: str
    encoding: Literal["utf-8", "base64"] = "utf-8"

    @field_validator("path")
    @classmethod
    def safe_path(cls, value: str) -> str:
        return validate_workspace_path(value)

    @model_validator(mode="after")
    def validate_binary_content(self):
        if self.encoding == "base64":
            try:
                b64decode(self.content, validate=True)
            except (Base64Error, ValueError) as exc:
                raise ValueError("base64 项目文件内容格式无效") from exc
        return self


class RunCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    workflow_id: str | None = None
    version: int | None = Field(default=None, ge=1)
    workflow: Workflow | None = None
    name: str = Field(default="临时运行", min_length=1, max_length=120)
    requirement: str = Field(
        default="提示在最后一次点击后 3 秒消失，淡出时再次点击也要重新计时",
        min_length=1,
        max_length=8000,
    )
    project_files: list[RunProjectFile] = Field(default_factory=list)

    @model_validator(mode="after")
    def require_workflow_reference_or_snapshot(self):
        # 两种启动方式二选一：引用已保存版本，或直接提交当前画布快照。
        if (self.workflow_id is None) == (self.workflow is None):
            raise ValueError("workflow_id 与 workflow 必须且只能提供一个")
        paths = [file.path for file in self.project_files]
        if len(paths) != len(set(paths)):
            raise ValueError("项目上下文中存在重复路径")
        return self

class ApprovalDecision(BaseModel):
    model_config = ConfigDict(extra="forbid")

    decision: Literal["approve", "reject"]
    comment: str = Field(default="", max_length=2000)
    acceptance_criteria: list[str] | None = Field(default=None, max_length=20)

    @model_validator(mode="after")
    def validate_criteria(self):
        if self.acceptance_criteria is not None and any(
            not item.strip() or len(item) > 500 for item in self.acceptance_criteria
        ):
            raise ValueError("验收条目长度必须在 1 到 500 个字符之间")
        return self
