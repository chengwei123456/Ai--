import json
from pathlib import Path
import sys


def analyze(requirement):
    """产品角色：整理本次任务的验收要求。"""
    return [requirement, "淡出时再次点击后，关闭计时从本次点击重新开始"]


def develop(requirements, feedback):
    """开发角色：收到测试失败证据时，打开点击重置计时。"""
    restart_on_click = bool(feedback)
    return {"restart_on_click": restart_on_click, "duration_ms": 3000}


def test_change(config, should_pass):
    """测试角色：暂时返回任务文件中预先约定的结果。"""
    failure = "退出动画中再次点击后没有重新计时"
    passed = config["restart_on_click"] and should_pass
    return {"passed": passed, "failures": [] if passed else [failure]}


def simulate(task):
    """跑一次完整任务，返回执行路径与最终结果。"""
    requirements = analyze(task["requirement"])
    feedback = []
    path = ["产品 A"]
    max_attempts = task["max_retries"] + 1

    for attempt in range(1, max_attempts + 1):
        # 测试结果数量不足时停下来，不假装已经通过。
        if attempt > len(task["test_results"]):
            return {"status": "manual", "attempts": attempt - 1, "path": path}

        config = develop(requirements, feedback)
        print(f"第 {attempt} 轮尝试，配置：{config}")
        path.extend(["开发 B", "测试 C"])
        result = test_change(config, task["test_results"][attempt - 1])

        if result["passed"]:
            path.append("交付")
            return {
                "status": "delivered",
                "attempts": attempt,
                "path": path,
                "config": config,
            }

        # 这一轮的失败证据会作为下一轮 B 的输入。
        feedback = result["failures"]

    path.append("转人工")
    return {"status": "manual", "attempts": max_attempts, "path": path}


def main():
    # argv[1] 是用户在命令行传进来的第一个参数，也就是任务文件路径。
    task_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("fixtures/task.json")
    task = json.loads(task_path.read_text(encoding="utf-8"))
    result = simulate(task)
    print("执行路径：" + " → ".join(result["path"]))
    print(f"执行状态：{result['status']}；尝试轮数：{result['attempts']}")
    if "config" in result:
        print(f"最终配置：{result['config']}")


if __name__ == "__main__":
    main()
