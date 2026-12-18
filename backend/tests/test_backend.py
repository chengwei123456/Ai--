"""后端工作流校验、真实浏览器验证和 API 状态竞态回归测试。"""

import os
import tempfile
import time
from pathlib import Path

os.environ.setdefault("AGENTCANVAS_DATA_DIR", tempfile.mkdtemp(prefix="agentcanvas-tests-"))
os.environ.setdefault("AGENTCANVAS_AGENT_MODE", "mock")

from fastapi.testclient import TestClient

from app.engine.graph import GraphValidationError, next_step, validate_graph
from app.main import app
from app.schemas import Workflow


def sample_workflow(max_retries: int = 2) -> dict:
    """使用前端 schema_version=1 格式，节点位置只负责展示。"""
    return {
        "schema_version": 1,
        "nodes": [
            {"id": "start", "kind": "start", "position": {"x": 0, "y": 0}, "config": {}},
            {"id": "product", "kind": "agent", "position": {"x": 1, "y": 0}, "config": {"role": "product"}},
            {"id": "approval", "kind": "approval", "position": {"x": 2, "y": 0}, "config": {}},
            {"id": "developer", "kind": "agent", "position": {"x": 3, "y": 0}, "config": {"role": "developer"}},
            {"id": "browser", "kind": "browser_test", "position": {"x": 3, "y": 1}, "config": {}},
            {"id": "condition", "kind": "condition", "position": {"x": 4, "y": 1}, "config": {}},
            {"id": "retry", "kind": "retry", "position": {"x": 4, "y": 2}, "config": {"max_retries": max_retries}},
            {"id": "end", "kind": "end", "position": {"x": 5, "y": 1}, "config": {}},
        ],
        "edges": [
            {"id": "e1", "source": "start", "port": "next", "target": "product"},
            {"id": "e2", "source": "product", "port": "next", "target": "approval"},
            {"id": "e3", "source": "approval", "port": "next", "target": "developer"},
            {"id": "e4", "source": "developer", "port": "next", "target": "browser"},
            {"id": "e5", "source": "browser", "port": "next", "target": "condition"},
            {"id": "e6", "source": "condition", "port": "true", "target": "end"},
            {"id": "e7", "source": "condition", "port": "false", "target": "retry"},
            {"id": "e8", "source": "retry", "port": "next", "target": "developer"},
        ],
    }


def test_graph_uses_edges_instead_of_node_array_order():
    workflow = Workflow.model_validate(sample_workflow())
    validate_graph(workflow)
    assert next_step(workflow, "condition", "false") == "retry"
    assert next_step(workflow, "condition", "true") == "end"


def test_graph_rejects_missing_target_and_names_the_edge():
    raw = sample_workflow()
    raw["edges"][0]["target"] = "missing-node"
    with _raises_graph_error("e1"):
        validate_graph(Workflow.model_validate(raw))


def test_graph_rejects_missing_condition_branch():
    raw = sample_workflow()
    raw["edges"] = [edge for edge in raw["edges"] if edge["id"] != "e7"]
    with _raises_graph_error("false"):
        validate_graph(Workflow.model_validate(raw))


class _raises_graph_error:
    def __init__(self, text: str):
        self.text = text

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        assert exc_type is GraphValidationError
        assert self.text in str(exc)
        return True


def wait_for_status(client: TestClient, run_id: str, expected: str, timeout: float = 20) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        response = client.get(f"/api/runs/{run_id}")
        assert response.status_code == 200
        run = response.json()
        if run["status"] == expected:
            return run
        if run["status"] in {"completed", "manual", "rejected", "cancelled", "failed", "interrupted"}:
            if run["status"] != expected:
                raise AssertionError(f"运行提前结束为 {run['status']}，节点历史：{run['node_runs']}")
        time.sleep(0.04)
    raise AssertionError(f"等待运行状态 {expected} 超时")


def start_run(client: TestClient, workflow: dict | None = None) -> str:
    response = client.post(
        "/api/runs",
        json={"workflow": workflow or sample_workflow(), "name": "自动化验证", "requirement": "提示点击后关闭"},
    )
    assert response.status_code == 202, response.text
    return response.json()["id"]


def approve_when_waiting(client: TestClient, run_id: str, criteria: list[str] | None = None):
    wait_for_status(client, run_id, "waiting_approval")
    return client.post(
        f"/api/runs/{run_id}/decision",
        json={"decision": "approve", "comment": "确认验收标准", "acceptance_criteria": criteria},
    )


def test_run_retries_real_browser_failure_then_delivers_and_replays_sse():
    with TestClient(app) as client:
        run_id = start_run(client)
        edited_criteria = ["通过审批编辑后的验收条目"]
        approval = approve_when_waiting(client, run_id, edited_criteria)
        assert approval.status_code == 200
        duplicate = client.post(f"/api/runs/{run_id}/decision", json={"decision": "approve"})
        assert duplicate.status_code == 409

        run = wait_for_status(client, run_id, "completed")
        assert run["workflow_id"] is None
        attempts = {(item["node_id"], item["attempt"]): item for item in run["node_runs"]}
        assert ("developer", 1) in attempts and ("developer", 2) in attempts
        first_test = attempts[("browser", 1)]["output"]
        second_test = attempts[("browser", 2)]["output"]
        assert first_test["passed"] is False
        assert any(failure["case_id"] in {"T3", "T4"} for failure in first_test["failures"])
        assert second_test["passed"] is True
        feedback = attempts[("developer", 2)]["input"]["previous_test_feedback"]
        assert feedback
        assert attempts[("developer", 2)]["input"]["approved_spec"]["acceptance_criteria"] == edited_criteria

        replay = client.get(f"/api/runs/{run_id}/events", headers={"Last-Event-ID": "1"})
        assert replay.status_code == 200
        ids = [int(line[4:]) for line in replay.text.splitlines() if line.startswith("id: ")]
        assert ids and ids == sorted(set(ids)) and ids[0] > 1
        assert "event: run.completed" in replay.text


def test_zero_retry_budget_routes_to_manual_after_first_failed_test():
    with TestClient(app) as client:
        run_id = start_run(client, sample_workflow(max_retries=0))
        assert approve_when_waiting(client, run_id).status_code == 200
        run = wait_for_status(client, run_id, "manual")
        browser_attempts = [item for item in run["node_runs"] if item["node_id"] == "browser"]
        assert len(browser_attempts) == 1


def test_cancelled_approval_cannot_be_resumed_or_changed_back_to_success():
    with TestClient(app) as client:
        run_id = start_run(client)
        wait_for_status(client, run_id, "waiting_approval")
        cancelled = client.post(f"/api/runs/{run_id}/cancel")
        assert cancelled.status_code == 200
        late_decision = client.post(f"/api/runs/{run_id}/decision", json={"decision": "approve"})
        assert late_decision.status_code == 409
        run = client.get(f"/api/runs/{run_id}").json()
        assert run["status"] == "cancelled"
        assert [item["node_id"] for item in run["node_runs"]] == ["start", "product", "approval"]


def test_workflow_versions_are_persisted_and_run_snapshot_is_immutable():
    with TestClient(app) as client:
        graph = sample_workflow()
        first = client.post("/api/workflows", json={"id": "demo", "name": "Demo", "graph": graph})
        assert first.status_code == 201
        assert first.json()["created_at"]
        graph["nodes"][0]["config"]["title"] = "第二版开始"
        second = client.post("/api/workflows", json={"id": "demo", "name": "Demo", "graph": graph})
        assert second.json()["version"] == 2
        old = client.get("/api/workflows/demo?version=1").json()
        assert old["graph"]["nodes"][0]["config"] == {}

        created = client.post("/api/runs", json={"workflow_id": "demo", "version": 1})
        assert created.status_code == 202
        detail = client.get(f"/api/runs/{created.json()['id']}").json()
        assert detail["workflow_version"] == 1
        assert detail["snapshot"]["nodes"][0]["config"] == {}


def test_workflow_manager_can_list_versions_and_rename_without_creating_a_version():
    with TestClient(app) as client:
        graph = sample_workflow()
        first = client.post("/api/workflows", json={"id": "managed", "name": "旧名称", "graph": graph})
        second = client.post("/api/workflows", json={"id": "managed", "name": "旧名称", "graph": graph})
        assert first.status_code == 201
        assert second.json()["version"] == 2

        versions = client.get("/api/workflows/managed/versions")
        assert versions.status_code == 200
        assert [item["version"] for item in versions.json()["items"]] == [2, 1]

        renamed = client.patch("/api/workflows/managed", json={"name": "新名称"})
        assert renamed.status_code == 200
        assert client.get("/api/workflows/managed").json()["name"] == "新名称"
        assert client.get("/api/workflows/managed?version=1").json()["name"] == "新名称"
        assert len(client.get("/api/workflows/managed/versions").json()["items"]) == 2

