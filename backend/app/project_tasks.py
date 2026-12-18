"""项目任务的计划与改动提案接口；不会直接写用户项目。"""

import difflib
from pathlib import PurePosixPath
from typing import Any, Literal

from fastapi import APIRouter, HTTPException
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
    model_validator,
)

from app.engine.agents import AgentExecutionError, AgentProvider

router = APIRouter(prefix="/api/project-tasks", tags=["project-tasks"])
MAX_FILES = 50
MAX_CONTEXT_BYTES = 80 * 1024
MAX_PROPOSAL_BYTES = 200 * 1024


def validate_project_path(value: str) -> str:
    """只允许项目内相对路径，并在数据交给模型前过滤常见凭证文件。"""
    path = value.strip().replace("\\", "/")
    parts = path.split("/")
    if (
        not path or len(path) > 500 or path.startswith("/") or ":" in path
        or any(part in {"", ".", ".."} for part in parts)
        or any(ord(character) < 32 for character in path)
        or any(part.lower() in {".git", ".ssh", ".aws", ".azure", ".kube", ".config", "node_modules", ".venv", "venv"} for part in parts)
    ):
        raise ValueError("项目文件路径必须是安全的相对路径")
    name = parts[-1].lower()
    if name.startswith(".env") and name not in {".env.example", ".env.sample", ".env.template"}:
        raise ValueError("环境变量文件不会发送给模型或写入")
    if (
        "credential" in name or "secret" in name or "service-account" in name or "firebase-adminsdk" in name
        or name in {"id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", ".npmrc", ".pypirc", ".netrc", ".git-credentials", "token.json", "auth.json", ".htpasswd"}
    ):
        raise ValueError("凭证文件不会发送给模型或写入")
    if PurePosixPath(name).suffix in {".pem", ".p12", ".pfx", ".key"}:
        raise ValueError("密钥和证书文件不会发送给模型或写入")
    return path


class ProjectFile(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=500)
    content: str = Field(max_length=MAX_CONTEXT_BYTES)
    original_content: str | None = Field(default=None, max_length=MAX_PROPOSAL_BYTES)

    @field_validator("path")
    @classmethod
    def safe_path(cls, value: str) -> str:
        return validate_project_path(value)


class ProjectTask(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=160)
    description: str = Field(min_length=1, max_length=2000)
    files: list[str] = Field(min_length=1, max_length=20)
    new_files: list[str] = Field(default_factory=list, max_length=20)

    @field_validator("files")
    @classmethod
    def safe_files(cls, values: list[str]) -> list[str]:
        paths = [validate_project_path(path) for path in values]
        if len(paths) != len(set(paths)):
            raise ValueError("任务文件列表不能重复")
        return paths

    @field_validator("new_files")
    @classmethod
    def safe_new_files(cls, values: list[str]) -> list[str]:
        paths = [validate_project_path(path) for path in values]
        if len(paths) != len(set(paths)):
            raise ValueError("新建文件列表不能重复")
        return paths


class PlanTask(ProjectTask):
    id: str = Field(default="", max_length=80)
    files: list[str] = Field(default_factory=list, max_length=20)

    @model_validator(mode="after")
    def require_files(self):
        if not self.files and not self.new_files:
            raise ValueError("任务必须至少包含一个现有文件或新建文件")
        if set(self.files).intersection(self.new_files):
            raise ValueError("现有文件和新建文件路径不能重复")
        return self


class PlanResult(BaseModel):
    model_config = ConfigDict(extra="forbid")
    summary: str = Field(min_length=1, max_length=1000)
    tasks: list[PlanTask] = Field(min_length=1, max_length=12)


class ProjectPlanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider_id: str = Field(min_length=1, max_length=120)
    model_id: str = Field(min_length=1, max_length=200)
    requirement: str = Field(min_length=1, max_length=8000)
    files: list[ProjectFile] = Field(default_factory=list, max_length=MAX_FILES)
    available_files: list[str] = Field(default_factory=list, max_length=1000)

    @model_validator(mode="after")
    def valid_context(self):
        _validate_files_and_size(self.files)
        paths = [validate_project_path(path) for path in self.available_files]
        if len(paths) != len(set(paths)):
            raise ValueError("项目文件清单中存在重复路径")
        if not {file.path for file in self.files}.issubset(set(paths)):
            raise ValueError("已选文件不在项目文件清单中")
        return self


class ProjectImplementRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider_id: str = Field(min_length=1, max_length=120)
    model_id: str = Field(min_length=1, max_length=200)
    requirement: str = Field(min_length=1, max_length=8000)
    summary: str = Field(min_length=1, max_length=1000)
    task: PlanTask
    available_files: list[str] = Field(default_factory=list, max_length=1000)
    files: list[ProjectFile] = Field(default_factory=list, max_length=MAX_FILES)

    @model_validator(mode="after")
    def valid_context(self):
        _validate_files_and_size(self.files)
        available = {validate_project_path(path) for path in self.available_files}
        if len(available) != len(self.available_files):
            raise ValueError("项目文件清单中存在重复路径")
        if not set(self.task.files).issubset(available):
            raise ValueError("现有任务文件不在项目文件清单中")
        if not set(self.task.new_files).isdisjoint(available):
            raise ValueError("新建文件路径已存在于项目文件清单中")
        if {file.path for file in self.files} != set(self.task.files):
            raise ValueError("实现上下文必须且只能包含全部现有任务文件")
        return self


class ReviewChange(BaseModel):
    """只包含浏览器生成的提案快照；复核接口没有写回项目的能力。"""

    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=500)
    original_content: str = Field(max_length=MAX_PROPOSAL_BYTES)
    proposed_content: str = Field(max_length=MAX_PROPOSAL_BYTES)
    is_new: bool

    @field_validator("path")
    @classmethod
    def safe_path(cls, value: str) -> str:
        return validate_project_path(value)


class ProjectReviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider_id: str = Field(min_length=1, max_length=120)
    model_id: str = Field(min_length=1, max_length=200)
    requirement: str = Field(min_length=1, max_length=8000)
    summary: str = Field(min_length=1, max_length=1000)
    tasks: list[PlanTask] = Field(min_length=1, max_length=12)
    changes: list[ReviewChange] = Field(min_length=1, max_length=50)
    context_files: list[ProjectFile] = Field(default_factory=list, max_length=MAX_FILES)

    @model_validator(mode="after")
    def valid_review_input(self):
        paths = [change.path for change in self.changes]
        if len(paths) != len(set(paths)):
            raise ValueError("复核文件列表不能包含重复路径")
        payload_size = sum(
            len(value.encode("utf-8"))
            for change in self.changes
            for value in (change.original_content, change.proposed_content)
        )
        context_paths = [file.path for file in self.context_files]
        if len(context_paths) != len(set(context_paths)):
            raise ValueError("复核上下文中存在重复文件")
        _validate_files_and_size(self.context_files)
        if payload_size > MAX_PROPOSAL_BYTES * 2:
            raise ValueError("复核内容超过 400 KiB")
        return self


class ReviewFinding(BaseModel):
    model_config = ConfigDict(extra="forbid")
    severity: Literal["info", "warning", "blocking"]
    title: str = Field(min_length=1, max_length=160)
    detail: str = Field(min_length=1, max_length=2000)
    path: str | None = Field(default=None, max_length=500)

    @field_validator("path")
    @classmethod
    def safe_path(cls, value: str | None) -> str | None:
        return validate_project_path(value) if value is not None else None


class ProjectReviewResult(BaseModel):
    model_config = ConfigDict(extra="forbid")
    verdict: Literal["ready", "concerns", "changes_requested"]
    summary: str = Field(min_length=1, max_length=2000)
    findings: list[ReviewFinding] = Field(default_factory=list, max_length=50)


def _validate_files_and_size(files: list[ProjectFile]) -> None:
    paths = [file.path for file in files]
    if len(paths) != len(set(paths)):
        raise ValueError("项目上下文中存在重复路径")
    if sum(len(file.content.encode("utf-8")) for file in files) > MAX_CONTEXT_BYTES:
        raise ValueError("发送给模型的项目上下文不能超过 80 KiB")


def _config(provider_id: str, model_id: str, prompt: str) -> dict[str, Any]:
    return {
        "provider": "openai_compatible", "model_provider_id": provider_id,
        "model_id": model_id, "temperature": 0.2, "prompt": prompt,
    }


async def _call_model(provider_id: str, model_id: str, prompt: str, inputs: dict[str, Any]) -> dict[str, Any]:
    try:
        output, _ = await AgentProvider().run(
            inputs=inputs, config=_config(provider_id, model_id, prompt)
        )
        return output
    except AgentExecutionError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.post("/plan")
async def create_project_plan(body: ProjectPlanRequest):
    """使用选定模型拆分任务；模型结果只返回给前端供用户确认。"""
    output = await _call_model(
        body.provider_id, body.model_id,
        "你是代码仓库任务规划 Agent。结合项目文件清单、用户选中的文件内容和需求，制定按依赖顺序排列的可执行计划。"
        "files 只能引用项目文件清单中的现有路径；new_files 只能用于确实需要创建的文件。最多 12 项，不要描述并行。"
        '{"summary":"计划概述","tasks":[{"id":"task-1","title":"标题",'
        '"description":"实现内容和验收点","files":["src/existing.ts"],"new_files":["src/new.ts"]}]}。只返回 JSON。',
        {
            "requirement": body.requirement,
            "available_files": body.available_files,
            "project_files": [{"path": file.path, "content": file.content} for file in body.files],
        },
    )
    try:
        plan = PlanResult.model_validate(output)
    except ValidationError as exc:
        raise HTTPException(status_code=502, detail="模型生成的计划格式无效，请重试") from exc
    known_paths = set(body.available_files)
    for index, task in enumerate(plan.tasks, start=1):
        if not task.id:
            task.id = f"task-{index}"
        if (
            not set(task.files).issubset(known_paths)
            or set(task.new_files).intersection(known_paths)
            or set(task.files).intersection(task.new_files)
        ):
            raise HTTPException(status_code=502, detail="计划引用了未知文件或将现有文件标记为新文件")
        known_paths.update(task.new_files)
    task_ids = [task.id for task in plan.tasks]
    if len(task_ids) != len(set(task_ids)):
        raise HTTPException(status_code=502, detail="模型生成的计划任务 ID 重复，请重试")
    return plan.model_dump()


@router.post("/implement-task")
async def implement_project_task(body: ProjectImplementRequest):
    """生成单项任务的文件提案和 diff，不在后端写入项目。"""
    output = await _call_model(
        body.provider_id, body.model_id,
        "你是代码修改 Agent。根据需求、已确认计划和当前子任务修改指定文件。"
        '{"changes":[{"path":"相对路径","content":"修改后的完整文件文本"}]}。'
        "只返回此 JSON 对象。仅能返回当前任务 files 和 new_files 中的路径，不要输出 Markdown。没有必要改的文件不必返回。",
        {
            "requirement": body.requirement, "plan": body.summary,
            "task": body.task.model_dump(),
            "project_files": [{"path": file.path, "content": file.content} for file in body.files],
        },
    )
    changes = output.get("changes")
    if not isinstance(changes, list) or not changes or len(changes) > len(body.task.files) + len(body.task.new_files):
        raise HTTPException(status_code=502, detail="模型生成的文件改动格式无效，请重试")

    context = {file.path: file.content for file in body.files}
    allowed = set(body.task.files) | set(body.task.new_files)
    new_paths, seen, result = set(body.task.new_files), set(), []
    total_bytes = 0
    for change in changes:
        if not isinstance(change, dict) or not isinstance(change.get("path"), str) or not isinstance(change.get("content"), str):
            raise HTTPException(status_code=502, detail="模型生成的文件改动格式无效，请重试")
        try:
            path = validate_project_path(change["path"])
        except ValueError as exc:
            raise HTTPException(status_code=502, detail="模型提出了不安全的文件路径") from exc
        content = change["content"]
        byte_count = len(content.encode("utf-8"))
        if path not in allowed or path in seen:
            raise HTTPException(status_code=502, detail="模型改动超出已确认的任务文件范围")
        if byte_count > MAX_PROPOSAL_BYTES or total_bytes + byte_count > MAX_PROPOSAL_BYTES:
            raise HTTPException(status_code=502, detail="本次文件改动总量超过 200 KiB")
        seen.add(path)
        total_bytes += byte_count
        original = context.get(path, "")
        baseline = next((file.original_content for file in body.files if file.path == path), None)
        if baseline is not None:
            original = baseline
        diff = "".join(difflib.unified_diff(
            original.splitlines(keepends=True), content.splitlines(keepends=True),
            fromfile=f"a/{path}", tofile=f"b/{path}",
        ))
        result.append({
            "path": path, "original_content": original,
            "proposed_content": content, "is_new": path in new_paths, "diff": diff,
        })
    return {"task_id": body.task.id, "changes": result}


@router.post("/review")
async def review_project_changes(body: ProjectReviewRequest):
    """让独立模型复核改动提案；复核结论只供用户决策，不会写入项目。"""
    output = await _call_model(
        body.provider_id,
        body.model_id,
        "你是独立代码审查 Agent。请对照用户需求和任务计划检查每个文件的完整内容。"
        "重点检查逻辑正确性、遗漏、回归风险、安全问题和与需求不符之处。"
        "只报告有依据的问题；没有问题时 findings 可以为空。不要修改文件，也不要声称已运行测试。"
        '{"verdict":"ready|concerns|changes_requested","summary":"复核结论",'
        '"findings":[{"severity":"info|warning|blocking","title":"问题标题",'
        '"detail":"具体依据和建议","path":"涉及的项目相对路径或 null"}]}。只返回 JSON。',
        {
            "requirement": body.requirement,
            "plan": body.summary,
            "tasks": [task.model_dump() for task in body.tasks],
            "project_context": [file.model_dump() for file in body.context_files],
            "proposed_changes": [change.model_dump() for change in body.changes],
        },
    )
    try:
        result = ProjectReviewResult.model_validate(output)
    except ValidationError as exc:
        raise HTTPException(status_code=502, detail="模型生成的复核结果格式无效，请重试") from exc

    changed_paths = {change.path for change in body.changes}
    if any(finding.path is not None and finding.path not in changed_paths for finding in result.findings):
        raise HTTPException(status_code=502, detail="复核结果引用了本次改动以外的文件")
    return result.model_dump()
