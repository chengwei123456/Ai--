import json
from pathlib import Path

from app.cli import simulate


def load_task():
    path = Path(__file__).parents[1] / "fixtures" / "task.json"
    return json.loads(path.read_text(encoding="utf-8"))


def test_one_failure_then_success_retries_and_delivers():
    task = load_task()
    result = simulate(task)

    assert result["status"] == "delivered"
    assert result["attempts"] == 2
    assert result["path"] == ["产品 A", "开发 B", "测试 C", "开发 B", "测试 C", "交付"]
    assert result["config"]["restart_on_click"] is True


def test_retry_limit_of_zero_stops_after_first_failure():
    task = load_task()
    task["max_retries"] = 0
    task["test_results"] = [False]

    result = simulate(task)

    assert result["status"] == "manual"
    assert result["attempts"] == 1
    assert result["path"][-1] == "转人工"


def test_missing_test_result_never_claims_success():
    task = load_task()
    task["test_results"] = []

    result = simulate(task)

    assert result["status"] == "manual"
    assert result["attempts"] == 0
