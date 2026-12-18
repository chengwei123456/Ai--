from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Position(BaseModel):
    x: float
    y: float


class Node(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=120)
    kind: Literal["start", "agent", "approval", "browser_test", "condition", "retry", "end"]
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

    @model_validator(mode="after")
    def require_workflow_reference_or_snapshot(self):
        # 两种启动方式二选一：引用已保存版本，或直接提交当前画布快照。
        if (self.workflow_id is None) == (self.workflow is None):
            raise ValueError("workflow_id 与 workflow 必须且只能提供一个")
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


class ImplementationProposal(BaseModel):
    """开发角色唯一允许交给实验页面的配置；不会执行模型生成的代码。"""

    model_config = ConfigDict(extra="forbid")

    duration_ms: int = Field(default=3000, ge=300, le=15000)
    restart_on_click: bool = False
    max_visible: int = Field(default=1, ge=1, le=1)
    reason: str = Field(default="", max_length=1000)


class RequirementSpec(BaseModel):
    """产品角色将自然语言需求整理成可审阅的验收清单。"""

    model_config = ConfigDict(extra="forbid")

    summary: str = Field(min_length=1, max_length=500)
    acceptance_criteria: list[str] = Field(min_length=1, max_length=20)
