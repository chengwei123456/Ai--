"""Regression coverage for generic graph execution, data mapping, and run APIs."""

import os
import tempfile
import time

os.environ.setdefault("AGENTCANVAS_DATA_DIR", tempfile.mkdtemp(prefix="agentcanvas-tests-"))
os.environ.setdefault("AGENTCANVAS_AGENT_MODE", "mock")

from fastapi.testclient import TestClient

from app.engine.graph import GraphValidationError, next_step, validate_graph
from app.main import app
from app.schemas import Workflow


def sample_workflow() -> dict:
    """A small, role-agnostic workflow with explicit agent-to-agent mappings."""
    return {
        "schema_version": 1,
        "nodes": [
            {"id": "start", "kind": "start", "position": {"x": 0, "y": 0}, "config": {}},
            {
                "id": "planner", "kind": "agent", "position": {"x": 1, "y": 0},
                "config": {"provider": "mock", "input_mapping": {"task": "$run.requirement"}},
            },
            {
                "id": "builder", "kind": "agent", "position": {"x": 2, "y": 0},
                "config": {
                    "provider": "mock",
                    "input_mapping": {
                        "task": "$run.requirement",
                        "plan": "$nodes.planner.output.data",
                    },
                },
            },
            {
                "id": "reviewer", "kind": "agent", "position": {"x": 3, "y": 0},
                "config": {
                    "provider": "mock",
                    "input_mapping": {
                        "plan": "$nodes.planner.output.data",
                        "result": "$nodes.builder.output.data",
                    },
                },
            },
            {"id": "end", "kind": "end", "position": {"x": 4, "y": 0}, "config": {}},
        ],
        "edges": [
            {"id": "e1", "source": "start", "port": "next", "target": "planner"},
            {"id": "e2", "source": "planner", "port": "next", "target": "builder"},
            {"id": "e3", "source": "builder", "port": "next", "target": "reviewer"},
            {"id": "e4", "source": "reviewer", "port": "next", "target": "end"},
        ],
    }


def test_graph_uses_connections_and_accepts_ancestor_input_mappings():
    raw = sample_workflow()
    raw["nodes"].reverse()
    workflow = Workflow.model_validate(raw)
    validate_graph(workflow)
    assert next_step(workflow, "planner") == "builder"


def test_graph_rejects_missing_target_and_names_the_edge():
    raw = sample_workflow()
    raw["edges"][0]["target"] = "missing-node"
    with _raises_graph_error("e1"):
        validate_graph(Workflow.model_validate(raw))


def test_graph_rejects_mapping_from_a_non_ancestor():
    raw = sample_workflow()
    raw["nodes"][1]["config"]["input_mapping"] = {"future": "$nodes.reviewer.output.data"}
    with _raises_graph_error("上游节点"):
        validate_graph(Workflow.model_validate(raw))


def test_graph_rejects_secrets_inside_workflow_node_config():
    raw = sample_workflow()
    raw["nodes"][1]["config"]["api_key"] = "must-not-be-stored"
    with _raises_graph_error("凭证"):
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
        if run["status"] in {"completed", "manual", "rejected", "cancelled", "failed", "interrupted"} and run["status"] != expected:
            raise AssertionError(f"Run ended early as {run['status']}: {run['node_runs']}")
        time.sleep(0.04)
    raise AssertionError(f"Timed out waiting for run status {expected}")


def start_run(client: TestClient, workflow: dict | None = None) -> str:
    response = client.post(
        "/api/runs",
        json={"workflow": workflow or sample_workflow(), "name": "generic run", "requirement": "Plan a research report"},
    )
    assert response.status_code == 202, response.text
    return response.json()["id"]


def test_generic_agents_receive_mapped_outputs_and_use_uniform_envelopes():
    with TestClient(app) as client:
        run_id = start_run(client)
        run = wait_for_status(client, run_id, "completed")
        attempts = {item["node_id"]: item for item in run["node_runs"]}

        assert attempts["planner"]["input"]["mapped"]["task"] == "Plan a research report"
        assert attempts["builder"]["input"]["mapped"]["plan"] == attempts["planner"]["output"]["data"]
        assert attempts["reviewer"]["input"]["mapped"]["result"] == attempts["builder"]["output"]["data"]
        for item in attempts.values():
            assert set(item["output"]) == {"data", "meta"}
            assert item["error"] is None

        replay = client.get(f"/api/runs/{run_id}/events", headers={"Last-Event-ID": "1"})
        assert replay.status_code == 200
        assert "event: node.started" in replay.text
        assert "event: node.completed" in replay.text
        assert "event: run.completed" in replay.text


def test_condition_routes_using_a_mapped_json_value():
    workflow = {
        "schema_version": 1,
        "nodes": [
            {"id": "start", "kind": "start", "position": {"x": 0, "y": 0}, "config": {}},
            {
                "id": "agent", "kind": "agent", "position": {"x": 1, "y": 0},
                "config": {"provider": "mock", "mock_output": {"approved": True}},
            },
            {
                "id": "condition", "kind": "condition", "position": {"x": 2, "y": 0},
                "config": {
                    "input_mapping": {"approved": "$nodes.agent.output.data.approved"},
                    "condition_field": "approved", "condition_operator": "equals", "condition_value": True,
                },
            },
            {"id": "accepted", "kind": "end", "position": {"x": 3, "y": -1}, "config": {}},
            {"id": "rejected", "kind": "end", "position": {"x": 3, "y": 1}, "config": {}},
        ],
        "edges": [
            {"id": "e1", "source": "start", "port": "next", "target": "agent"},
            {"id": "e2", "source": "agent", "port": "next", "target": "condition"},
            {"id": "e3", "source": "condition", "port": "true", "target": "accepted"},
            {"id": "e4", "source": "condition", "port": "false", "target": "rejected"},
        ],
    }
    with TestClient(app) as client:
        run_id = start_run(client, workflow)
        run = wait_for_status(client, run_id, "completed")
        records = {item["node_id"]: item for item in run["node_runs"]}
        assert records["condition"]["output"]["data"]["passed"] is True
        assert records["accepted"]["status"] == "completed"
        assert "rejected" not in records


def test_mapping_runtime_error_is_saved_on_the_node_with_standard_shape():
    workflow = sample_workflow()
    workflow["nodes"][2]["config"]["input_mapping"]["plan"] = "$nodes.planner.output.data.missing"
    with TestClient(app) as client:
        run_id = start_run(client, workflow)
        run = wait_for_status(client, run_id, "failed")
        builder = next(item for item in run["node_runs"] if item["node_id"] == "builder")
        assert builder["status"] == "failed"
        assert set(builder["input"]) == {"run", "node", "upstream", "mapped"}
        assert builder["error"]["code"] == "AgentExecutionError"
        assert "输入映射路径不存在" in builder["error"]["message"]
        replay = client.get(f"/api/runs/{run_id}/events")
        assert "event: node.failed" in replay.text


def test_cancelled_approval_cannot_be_resumed_or_changed_back_to_success():
    workflow = {
        "schema_version": 1,
        "nodes": [
            {"id": "start", "kind": "start", "position": {"x": 0, "y": 0}, "config": {}},
            {"id": "approval", "kind": "approval", "position": {"x": 1, "y": 0}, "config": {}},
            {"id": "end", "kind": "end", "position": {"x": 2, "y": 0}, "config": {}},
        ],
        "edges": [
            {"id": "e1", "source": "start", "port": "next", "target": "approval"},
            {"id": "e2", "source": "approval", "port": "next", "target": "end"},
        ],
    }
    with TestClient(app) as client:
        run_id = start_run(client, workflow)
        wait_for_status(client, run_id, "waiting_approval")
        cancelled = client.post(f"/api/runs/{run_id}/cancel")
        assert cancelled.status_code == 200
        late_decision = client.post(f"/api/runs/{run_id}/decision", json={"decision": "approve"})
        assert late_decision.status_code == 409
        run = client.get(f"/api/runs/{run_id}").json()
        assert run["status"] == "cancelled"
        assert [item["node_id"] for item in run["node_runs"]] == ["start", "approval"]


def test_workflow_versions_are_persisted_and_run_snapshot_is_immutable():
    with TestClient(app) as client:
        graph = sample_workflow()
        first = client.post("/api/workflows", json={"id": "generic-demo", "name": "Generic", "graph": graph})
        assert first.status_code == 201
        graph["nodes"][0]["config"]["title"] = "Renamed start"
        second = client.post("/api/workflows", json={"id": "generic-demo", "name": "Generic", "graph": graph})
        assert second.json()["version"] == 2
        old = client.get("/api/workflows/generic-demo?version=1").json()
        assert old["graph"]["nodes"][0]["config"] == {}

        created = client.post("/api/runs", json={"workflow_id": "generic-demo", "version": 1})
        assert created.status_code == 202
        detail = client.get(f"/api/runs/{created.json()['id']}").json()
        assert detail["workflow_version"] == 1
        assert detail["snapshot"]["nodes"][0]["config"] == {}


def test_workflow_manager_can_list_versions_and_rename_without_creating_a_version():
    with TestClient(app) as client:
        graph = sample_workflow()
        first = client.post("/api/workflows", json={"id": "managed", "name": "Old name", "graph": graph})
        second = client.post("/api/workflows", json={"id": "managed", "name": "Old name", "graph": graph})
        assert first.status_code == 201
        assert second.json()["version"] == 2

        versions = client.get("/api/workflows/managed/versions")
        assert versions.status_code == 200
        assert [item["version"] for item in versions.json()["items"]] == [2, 1]

        renamed = client.patch("/api/workflows/managed", json={"name": "New name"})
        assert renamed.status_code == 200
        assert client.get("/api/workflows/managed").json()["name"] == "New name"
        assert client.get("/api/workflows/managed?version=1").json()["name"] == "New name"
        assert len(client.get("/api/workflows/managed/versions").json()["items"]) == 2
