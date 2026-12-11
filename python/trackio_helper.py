#!/usr/bin/env python3
"""
Lightweight Hugging Face Trackio telemetry adapter for MLStack.
Reads a JSON payload from stdin with run metadata, params, and metrics,
and logs them to a local Trackio project (SQLite/Parquet, zero server required).
"""
import json
import sys


def main() -> int:
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"Invalid Trackio payload: {exc}"}))
        return 1

    try:
        import trackio  # type: ignore
    except ImportError:
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": "trackio is not installed in the adapter Python environment (install with: pip install trackio)",
                }
            )
        )
        return 1

    project = str(payload.get("project") or "mlstack")
    run_name = str(payload.get("run_name") or payload.get("run_id") or "run")
    config = payload.get("config") or {}
    points = payload.get("metrics") or []
    space_id = payload.get("space_id")

    try:
        init_kwargs = {"project": project, "name": run_name, "config": config}
        if space_id:
            init_kwargs["space_id"] = space_id
        run = trackio.init(**init_kwargs)
        by_step: dict[int, dict[str, float]] = {}
        for pt in points:
            step = int(pt.get("step", 0))
            name = str(pt.get("name", ""))
            val = pt.get("value")
            if name and isinstance(val, (int, float)):
                by_step.setdefault(step, {})[name] = float(val)
        for step in sorted(by_step.keys()):
            trackio.log(by_step[step], step=step)
        trackio.finish()
        run_id = getattr(run, "id", None) or getattr(run, "name", None) or run_name
        print(json.dumps({"ok": True, "project": project, "run_id": str(run_id), "steps_logged": len(by_step)}))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"Trackio logging failed: {exc}"}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
