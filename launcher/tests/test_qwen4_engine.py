"""The second answer model's tensor-parallel pair under Compose.

compose/compose.qwen4.yaml and scripts/qwen4.sh replace two hand-typed
`docker run` containers (qwen4-test-head / qwen4-test-worker, 2026-12-04).
What is pinned here:

* the rendered command line of each rank is the one those containers ran
  (read back with `docker inspect` on 2026-12-05), with exactly one `serve`
  (a doubled `serve serve` exits 2) and engine arguments byte-identical on
  both ranks (vLLM's multi-node executor needs the same config on each);
* the pair survives a reboot (`restart: unless-stopped`), dies before the main
  model (`oom_score_adj: 800`) and carries the main pair's last-resort
  healthcheck tiers that re-pair it without a controller;
* a `docker compose up -d` without a profile starts nothing, so no hand-typed
  command can put a second rank on the head;
* the script starts the worker rank before the head, refuses before starting
  anything when the image, the weights or the hand-run pair are in the way,
  and never names a Compose project but its own.

The Compose checks shell out to `docker compose config` (render only, nothing
is created) and skip without Docker Compose v2.24+. The script runs against
fake `docker`, `ssh`, `scp` and `curl` on PATH inside a temporary copy of the
repository: nothing here touches Docker, a socket or the network.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

try:
    from . import test_compose_overlays as overlays
    from .support import REPO_ROOT
except ImportError:  # `unittest discover -s launcher/tests` imports top-level modules.
    import test_compose_overlays as overlays
    from support import REPO_ROOT

COMPOSE_FILE = REPO_ROOT / "compose" / "compose.qwen4.yaml"
SCRIPT = REPO_ROOT / "scripts" / "qwen4.sh"
HEAD_IP = "10.100.184.1"
WORKER_IP = "10.100.184.2"
IMAGE = "vllm/vllm-openai@sha256:63a160daa7b2c7eac713d2097c6d84d52d4ccf9a935788acdd610a563d39d286"
MODEL_DIR = "Qwen--Qwen4-35B-A3B-FP8--4d35041fcd01"

#: Everything both ranks share, in the order the hand-run containers carried
#: it (`docker inspect qwen4-test-head|qwen4-test-worker` .Config.Cmd, after
#: the image's own entrypoint was replaced with `vllm`).
SHARED_ENGINE_ARGS = [
    "serve", f"/models/repos/{MODEL_DIR}",
    "--served-model-name", "Qwen/Qwen4-35B-A3B-FP8",
    "--max-model-len", "262144", "--max-num-seqs", "16",
    "--gpu-memory-utilization", "0.20", "--kv-cache-memory-bytes", "2147483648",
    "--kv-cache-dtype", "fp8", "--trust-remote-code", "--gdn-prefill-backend", "flashinfer",
    "--enable-chunked-prefill", "--enable-prefix-caching", "--max-num-batched-tokens", "8192",
    "--tensor-parallel-size", "2", "--pipeline-parallel-size", "1",
    "--distributed-executor-backend", "mp", "--nnodes", "2",
    "--master-addr", HEAD_IP, "--master-port", "29502", "--distributed-timeout-seconds", "300",
    "--engram-config", '{"disk_offload":true}',
]
HEAD_ONLY_ARGS = [
    "--host", HEAD_IP, "--port", "8010", "--reasoning-parser", "qwen4", "--tool-call-parser", "qwen4",
    "--enable-auto-tool-choice", "--node-rank", "0",
]
WORKER_ONLY_ARGS = ["--node-rank", "1", "--headless"]
COMMON_ENV = {
    "HF_HUB_OFFLINE": "1",
    "NCCL_SOCKET_IFNAME": "enp1s0f1np1",
    "GLOO_SOCKET_IFNAME": "enp1s0f1np1",
    "NCCL_IB_HCA": "rocep1s0f1,roceP2p1s0f1",
    "NCCL_IB_DISABLE": "0",
    "VLLM_ALLREDUCE_USE_FLASHINFER": "0",
}
RENDER_ENV = {"QWEN4_HEAD_IP": HEAD_IP, "QWEN4_WORKER_IP": WORKER_IP, "QWEN4_MODEL_CACHE": "/srv/model-cache"}


def _render(*args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    clean = {k: v for k, v in os.environ.items() if not k.startswith("QWEN4_")}
    clean.update(RENDER_ENV if env is None else env)
    return subprocess.run(
        ["docker", "compose", "-f", str(COMPOSE_FILE), *args],
        capture_output=True, text=True, env=clean, timeout=60, check=False,
    )


def _duration_seconds(value: str) -> float:
    """Compose renders durations Go-style: 20m0s, 1h0m0s, 30s."""
    total = 0.0
    for amount, unit in re.findall(r"(\d+(?:\.\d+)?)(h|m|s)", value):
        total += float(amount) * {"h": 3600, "m": 60, "s": 1}[unit]
    return total


@unittest.skipUnless(overlays.COMPOSE_AVAILABLE, "Docker Compose v2.24+ is required")
class Qwen4ComposeRenderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        rendered = {}
        for profile, service in (("head", "qwen4-head"), ("worker", "qwen4-worker")):
            result = _render("--profile", profile, "config", "--format", "json")
            if result.returncode != 0:
                raise AssertionError(result.stderr[-2000:])
            document = json.loads(result.stdout)
            rendered[profile] = (document, document["services"][service])
        cls.rendered = rendered

    def test_a_bare_up_without_a_profile_starts_nothing(self) -> None:
        # A worker rank on the head would need memory the head does not have.
        result = _render("config", "--services")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "")
        for profile, service in (("head", "qwen4-head"), ("worker", "qwen4-worker")):
            with self.subTest(profile=profile):
                document, _ = self.rendered[profile]
                self.assertEqual(list(document["services"]), [service])

    def test_each_rank_runs_the_hand_run_containers_command_line_with_one_serve(self) -> None:
        for profile, tail in (("head", HEAD_ONLY_ARGS), ("worker", WORKER_ONLY_ARGS)):
            with self.subTest(profile=profile):
                _, service = self.rendered[profile]
                self.assertEqual(service["entrypoint"], ["vllm"])
                self.assertEqual(service["command"], SHARED_ENGINE_ARGS + tail)
                self.assertEqual((service["entrypoint"] + service["command"]).count("serve"), 1)

    def test_both_ranks_build_the_same_engine_config(self) -> None:
        head = self.rendered["head"][1]["command"]
        worker = self.rendered["worker"][1]["command"]
        self.assertEqual(head[: -len(HEAD_ONLY_ARGS)], worker[: -len(WORKER_ONLY_ARGS)])
        self.assertEqual(self.rendered["head"][1]["image"], self.rendered["worker"][1]["image"])

    def test_the_image_is_the_digest_both_nodes_hold(self) -> None:
        for profile in ("head", "worker"):
            with self.subTest(profile=profile):
                self.assertEqual(self.rendered[profile][1]["image"], IMAGE)

    def test_each_rank_gets_the_hand_run_environment_and_its_own_rail_address(self) -> None:
        self.assertEqual(self.rendered["head"][1]["environment"], {**COMMON_ENV, "VLLM_HOST_IP": HEAD_IP})
        self.assertEqual(self.rendered["worker"][1]["environment"], {**COMMON_ENV, "VLLM_HOST_IP": WORKER_IP})

    def test_host_settings_match_the_hand_run_pair_and_it_returns_after_a_reboot(self) -> None:
        for profile in ("head", "worker"):
            with self.subTest(profile=profile):
                document, service = self.rendered[profile]
                self.assertEqual(service["restart"], "unless-stopped")
                self.assertEqual(service["network_mode"], "host")
                self.assertEqual(service["ipc"], "host")
                self.assertEqual(int(service["shm_size"]), 16 * 1024**3)
                self.assertEqual(service["cap_add"], ["IPC_LOCK"])
                self.assertEqual([d["source"] for d in service["devices"]], ["/dev/infiniband"])
                self.assertEqual(service["ulimits"], {"core": {"soft": 1, "hard": 1}, "memlock": -1})
                self.assertTrue(service["init"])
                self.assertNotIn("ports", service)
                gpus = service["deploy"]["resources"]["reservations"]["devices"]
                self.assertEqual(gpus, [{"driver": "nvidia", "count": -1, "capabilities": ["gpu"]}])
                self.assertEqual(service["logging"], {"driver": "json-file", "options": {"max-size": "10m", "max-file": "3"}})
                mounts = {m["target"]: m for m in service["volumes"]}
                self.assertEqual(mounts["/models"]["source"], RENDER_ENV["QWEN4_MODEL_CACHE"])
                self.assertTrue(mounts["/models"]["read_only"])
                self.assertEqual(mounts["/root/.cache/vllm"]["source"], "kernel-cache")
                self.assertEqual(mounts["/root/.cache/flashinfer"]["source"], "fi-cache")
                # The caches the hand-run pair compiled into: a rename is a cold JIT.
                self.assertEqual(
                    document["volumes"],
                    {"kernel-cache": {"name": "qwen4test-kernel-cache", "external": True},
                     "fi-cache": {"name": "qwen4test-fi-cache", "external": True}},
                )

    def test_both_ranks_die_before_the_main_model(self) -> None:
        for profile in ("head", "worker"):
            with self.subTest(profile=profile):
                self.assertEqual(self.rendered[profile][1]["oom_score_adj"], 800)

    def test_the_healthchecks_dial_the_head_api_and_never_kill_a_loading_rank(self) -> None:
        for profile in ("head", "worker"):
            with self.subTest(profile=profile):
                check = self.rendered[profile][1]["healthcheck"]
                test = " ".join(check["test"])
                self.assertIn(f"http://{HEAD_IP}:8010/health", test)
                self.assertIn("pgrep -o -f '/usr/local/bin/vl[l]m serve'", test)
                # `config` prints the escaped `$$`; Compose hands Docker a
                # single `$` at create (the live main head's check shows it).
                self.assertIn('kill -9 "$$main"', test)
                # The kill tier: 4 misses (two minutes at 30 s) on a process
                # older than 900 s. A warm load is ~6 min, so 900 s never
                # interrupts one; 4 misses re-pair inside the head's 300 s
                # rendezvous window.
                self.assertIn('-gt "900"', test)
                self.assertIn('-ge "4"', test)
                self.assertEqual(_duration_seconds(check["interval"]), 30)
                self.assertGreaterEqual(_duration_seconds(check["start_period"]), 15 * 60)
        self.assertIn("VLLM::Worke[r]", " ".join(self.rendered["worker"][1]["healthcheck"]["test"]))

    def test_the_addresses_and_the_model_cache_are_required_not_defaulted(self) -> None:
        for missing in ("QWEN4_HEAD_IP", "QWEN4_WORKER_IP", "QWEN4_MODEL_CACHE"):
            with self.subTest(missing=missing):
                env = {k: v for k, v in RENDER_ENV.items() if k != missing}
                result = _render("--profile", "head", "config", "--format", "json", env=env)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(missing, result.stderr)


class Qwen4ComposeTextTests(unittest.TestCase):
    """The committed file as text, for what a render cannot show."""

    def test_no_rail_address_or_home_directory_is_spelled_in_the_file(self) -> None:
        code = "\n".join(
            line for line in COMPOSE_FILE.read_text(encoding="utf-8").splitlines() if not line.lstrip().startswith("#")
        )
        self.assertNotIn("10.100.", code)
        self.assertNotIn("192.168.", code)
        self.assertNotIn("/home/", code)

    def test_the_project_name_is_the_heads_and_the_script_names_both(self) -> None:
        self.assertRegex(COMPOSE_FILE.read_text(encoding="utf-8"), r"(?m)^name: sf-local-ai-qwen4$")
        script = SCRIPT.read_text(encoding="utf-8")
        self.assertIn('QWEN4_HEAD_PROJECT="${QWEN4_HEAD_PROJECT:-sf-local-ai-qwen4}"', script)
        self.assertIn('QWEN4_WORKER_PROJECT="${QWEN4_WORKER_PROJECT:-sf-local-ai-qwen4-worker}"', script)

    def test_the_script_has_no_path_to_another_stack_or_a_container_lifecycle_call(self) -> None:
        # The hand-run pair's removal is printed for the operator (log_info),
        # never run; everything else must go through this project's Compose.
        lines = []
        for raw in SCRIPT.read_text(encoding="utf-8").splitlines():
            stripped = raw.strip()
            if not stripped or stripped.startswith("#") or "log_info" in stripped:
                continue
            lines.append(stripped)
        code = "\n".join(lines)
        self.assertNotRegex(code, r"\bdocker (stop|rm|restart|kill|run|start)\b")
        for other in ("head_compose", "worker_compose", "cluster-worker.sh", "cluster-sync.sh", "techsara up",
                      "compose.cluster-", "compose.dgx-spark", "sf-local-ai-worker\"", "_set_env"):
            with self.subTest(other=other):
                self.assertNotIn(other, code)


class Qwen4ScriptTests(unittest.TestCase):
    """scripts/qwen4.sh end to end against fakes, in a copy of the repository."""

    def setUp(self) -> None:
        if shutil.which("bash") is None or shutil.which("python3") is None:
            self.skipTest("bash and python3 are required")
        temporary = tempfile.TemporaryDirectory(prefix="techsara-qwen4-")
        self.addCleanup(temporary.cleanup)
        self.tmp = Path(temporary.name)
        self.repo = self.tmp / "repo"
        for relative in ("scripts/qwen4.sh", "scripts/lib/cluster-common.sh", "compose/compose.qwen4.yaml"):
            target = self.repo / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(REPO_ROOT / relative, target)
        self.head_cache = self.tmp / "head-cache"
        self.worker_cache = self.tmp / "worker-cache"
        for cache in (self.head_cache, self.worker_cache):
            (cache / "repos" / MODEL_DIR).mkdir(parents=True)
            (cache / "repos" / MODEL_DIR / "config.json").write_text("{}", encoding="utf-8")
        (self.repo / ".runtime").mkdir()
        (self.repo / ".runtime" / "generated.env").write_text(
            "TECHSARA_CLUSTER_MODE=dual\n"
            f"CLUSTER_HEAD_IP={HEAD_IP}\nCLUSTER_WORKER_IP={WORKER_IP}\n"
            f"CLUSTER_WORKER_SSH=techsphere@{WORKER_IP}\nCLUSTER_MASTER_PORT=29501\nVLLM_PORT=8000\n"
            f"TECHSARA_MODEL_CACHE={self.head_cache}\n",
            encoding="utf-8",
        )
        (self.repo / ".env").write_text(
            f"CLUSTER_WORKER_MODEL_CACHE={self.worker_cache}\nALT_MAIN_BASE_URL=http://{HEAD_IP}:8010/v1\n",
            encoding="utf-8",
        )
        self.home = self.tmp / "home"
        (self.home / ".techsara-cluster").mkdir(parents=True)
        self.log = self.tmp / "calls.log"
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        self._fake(bin_dir / "docker", f"""
node="${{FAKE_NODE:-head}}"
printf '%s docker %s | image=%s cache=%s maxlen=%s\\n' "$node" "$*" "${{QWEN4_IMAGE-}}" "${{QWEN4_MODEL_CACHE-}}" "${{QWEN4_MAX_MODEL_LEN-unset}}" >> "{self.log}"
case "$1 $2" in
  "image inspect") case " ${{FAKE_IMAGE_MISSING:-}} " in *" $node "*) exit 1 ;; esac; exit 0 ;;
  "volume inspect"|"volume create") exit 0 ;;
esac
if [ "$1" = ps ]; then
  for entry in ${{FAKE_LEGACY_RUNNING:-}}; do
    case "$*" in *"name=^/${{entry#*:}}\\$"*) [ "${{entry%%:*}}" = "$node" ] && echo 0123456789ab ;; esac
  done
fi
# A rank that exists has an ID; FAKE_RECREATES=<node> gives that node's rank
# a new ID once its `up -d` ran, the way a recreate does.
if [ "$1" = compose ]; then
  case "$*" in
    *" ps -a -q"*)
      case " ${{FAKE_RANKS_EXIST:-}} " in *" $node "*) ;; *) exit 0 ;; esac
      if [ -e "{self.tmp}/recreated-$node" ]; then echo "$node-new"; else echo "$node-old"; fi ;;
    *" up -d"*)
      case " ${{FAKE_RECREATES:-}} " in *" $node "*) touch "{self.tmp}/recreated-$node" ;; esac ;;
  esac
fi
exit 0
""")
        # ssh_worker passes `-- <command>`; run it here as "the worker".
        self._fake(bin_dir / "ssh", f"""
printf 'ssh %s\\n' "$*" >> "{self.log}"
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
shift
FAKE_NODE=worker exec bash -c "$*"
""")
        self._fake(bin_dir / "scp", f"""
printf 'scp %s\\n' "$*" >> "{self.log}"
dest="${{@: -1}}"; dest="${{dest#*:}}"
for arg in "$@"; do [ -f "$arg" ] && cp "$arg" "$dest"; done
exit 0
""")
        self._fake(bin_dir / "curl", f"""
printf 'curl %s\\n' "$*" >> "{self.log}"
[ -z "${{FAKE_CURL_DOWN:-}}" ] || exit 7
case "$*" in
  *"/v1/completions"*) echo '{{"choices":[{{"text":" Paris."}}],"usage":{{"completion_tokens":2}}}}' ;;
  *"/v1/models"*) echo '{{"data":[{{"id":"Qwen/Qwen4-35B-A3B-FP8"}}]}}' ;;
  *"%{{http_code}}"*) printf 200 ;;
esac
exit 0
""")
        self._fake(bin_dir / "sleep", "exit 0\n")
        self.path = f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}"

    @staticmethod
    def _fake(path: Path, body: str) -> None:
        path.write_text("#!/usr/bin/env bash\n" + body.lstrip("\n"), encoding="utf-8")
        path.chmod(0o755)

    def _run(self, *args: str, **env: str) -> tuple[subprocess.CompletedProcess[str], list[str]]:
        if self.log.exists():
            self.log.unlink()
        environment = {"PATH": self.path, "HOME": str(self.home), "NO_COLOR": "1", **env}
        result = subprocess.run(
            ["bash", str(self.repo / "scripts" / "qwen4.sh"), *args],
            env=environment, capture_output=True, text=True, timeout=60, check=False,
        )
        calls = self.log.read_text(encoding="utf-8").splitlines() if self.log.exists() else []
        return result, calls

    @staticmethod
    def _compose_calls(calls: list[str]) -> list[str]:
        # The fake docker's own lines ("<node> docker compose ..."), not the
        # ssh line that carried a worker call.
        return [line for line in calls if re.match(r"^(head|worker) docker compose ", line)]

    def _index(self, calls: list[str], node: str, verb: str) -> int:
        for number, line in enumerate(self._compose_calls(calls)):
            if line.startswith(f"{node} docker compose") and f" {verb}" in line:
                return number
        self.fail(f"no `{verb}` on the {node}: {self._compose_calls(calls)}")

    def test_up_starts_the_worker_rank_first_then_the_head_and_proves_a_completion(self) -> None:
        result, calls = self._run("up")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertLess(self._index(calls, "worker", "up -d"), self._index(calls, "head", "up -d"))
        self.assertTrue(any("/v1/completions" in line for line in calls), "up ends with a real completion")
        self.assertTrue((self.home / ".techsara-cluster" / "compose.qwen4.yaml").is_file(), "the file reached the worker")

    def test_every_compose_call_names_only_this_pairs_projects_file_and_profile(self) -> None:
        seen = set()
        for action in (("up",), ("status",), ("logs", "worker"), ("down",)):
            _result, calls = self._run(*action)
            for line in self._compose_calls(calls):
                with self.subTest(action=action, call=line):
                    if line.startswith("worker "):
                        self.assertIn("compose --project-name sf-local-ai-qwen4-worker --profile worker -f compose.qwen4.yaml", line)
                    else:
                        self.assertIn("compose --project-name sf-local-ai-qwen4 --profile head -f compose/compose.qwen4.yaml", line)
                    seen.update(re.findall(r"--project-name (\S+)", line))
            for line in calls:
                with self.subTest(action=action, call=line):
                    self.assertNotRegex(line, r"docker (stop|rm|restart|kill|run|start) ")
        self.assertEqual(seen, {"sf-local-ai-qwen4", "sf-local-ai-qwen4-worker"})

    def test_each_rank_mounts_its_own_nodes_cache_and_a_knob_reaches_both_ranks(self) -> None:
        _result, calls = self._run("up", QWEN4_MAX_MODEL_LEN="131072")
        ups = {line.split(" ", 1)[0]: line for line in self._compose_calls(calls) if " up -d" in line}
        self.assertIn(f"cache={self.worker_cache} ", ups["worker"])
        self.assertIn(f"cache={self.head_cache} ", ups["head"])
        for node in ("head", "worker"):
            with self.subTest(node=node):
                self.assertIn(f"image={IMAGE} ", ups[node])
                self.assertIn("maxlen=131072", ups[node])

    def test_a_running_pair_whose_definitions_did_not_change_is_left_alone(self) -> None:
        result, calls = self._run("up", FAKE_RANKS_EXIST="head worker")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        compose = self._compose_calls(calls)
        self.assertFalse([line for line in compose if "--force-recreate" in line or " restart" in line], compose)

    def test_a_recreated_worker_rank_takes_the_head_rank_with_it(self) -> None:
        # A new rank 1 can never join the running head's process group.
        result, calls = self._run("up", FAKE_RANKS_EXIST="head worker", FAKE_RECREATES="worker")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        head_up = [line for line in self._compose_calls(calls) if line.startswith("head ") and " up -d" in line]
        self.assertEqual(len(head_up), 1)
        self.assertIn("up -d --force-recreate", head_up[0])
        self.assertFalse([line for line in self._compose_calls(calls) if " restart" in line])

    def test_a_recreated_head_rank_restarts_the_running_worker_rank_to_meet_it(self) -> None:
        result, calls = self._run("up", FAKE_RANKS_EXIST="head worker", FAKE_RECREATES="head")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertLess(self._index(calls, "head", "up -d"), self._index(calls, "worker", "restart"))
        self.assertNotIn("--force-recreate", " ".join(self._compose_calls(calls)))

    def test_down_removes_the_head_rank_before_the_worker_rank(self) -> None:
        (self.home / ".techsara-cluster" / "compose.qwen4.yaml").write_text("", encoding="utf-8")
        result, calls = self._run("down")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertLess(self._index(calls, "head", "down"), self._index(calls, "worker", "down"))

    def test_a_worker_that_never_got_the_file_has_no_rank_to_stop_and_down_still_succeeds(self) -> None:
        result, calls = self._run("down")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertEqual([line.split(" ", 1)[0] for line in self._compose_calls(calls)], ["head"])
        self.assertIn("the worker has no", result.stdout)

    def _assert_refused_before_anything_started(self, result: subprocess.CompletedProcess[str], calls: list[str]) -> None:
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual([line for line in self._compose_calls(calls) if " up " in line or line.endswith(" up")], [])
        self.assertFalse(any(line.startswith("scp ") for line in calls), "nothing is copied either")

    def test_up_refuses_when_the_image_is_missing_on_either_node(self) -> None:
        for node in ("worker", "head"):
            with self.subTest(node=node):
                result, calls = self._run("up", FAKE_IMAGE_MISSING=node)
                self._assert_refused_before_anything_started(result, calls)
                self.assertIn(f"image {IMAGE} is not on {node}", result.stdout)

    def test_up_refuses_when_the_weights_are_missing_on_either_node(self) -> None:
        for cache, node in ((self.worker_cache, "worker"), (self.head_cache, "head")):
            with self.subTest(node=node):
                config = cache / "repos" / MODEL_DIR / "config.json"
                config.unlink()
                try:
                    result, calls = self._run("up")
                finally:
                    config.write_text("{}", encoding="utf-8")
                self._assert_refused_before_anything_started(result, calls)
                self.assertIn(f"weights are not in {cache}/repos/{MODEL_DIR} on {node}", result.stdout)

    def test_up_refuses_while_the_hand_run_pair_still_runs_and_prints_its_removal(self) -> None:
        for running in ("head:qwen4-test-head", "worker:qwen4-test-worker"):
            with self.subTest(running=running):
                result, calls = self._run("up", FAKE_LEGACY_RUNNING=running)
                self._assert_refused_before_anything_started(result, calls)
                self.assertIn("docker stop -t 120 qwen4-test-head && docker rm qwen4-test-head", result.stdout)
                self.assertIn("docker stop -t 120 qwen4-test-worker && docker rm qwen4-test-worker", result.stdout)

    def test_the_main_pairs_ports_are_refused_before_any_call(self) -> None:
        for knob, value in (("QWEN4_PORT", "8000"), ("QWEN4_MASTER_PORT", "29501")):
            with self.subTest(knob=knob):
                result, calls = self._run("up", **{knob: value})
                self.assertEqual(result.returncode, 2, result.stdout)
                self.assertIn(knob, result.stderr)
                self.assertEqual(calls, [])

    def test_up_fails_loudly_when_the_pair_never_answers(self) -> None:
        result, calls = self._run("up", FAKE_CURL_DOWN="1", QWEN4_READY_TIMEOUT_S="0")
        self.assertEqual(result.returncode, 2, result.stdout)
        self.assertIn("did not answer", result.stderr)
        self.assertFalse(any("/v1/completions" in line for line in calls))

    def test_status_reads_both_ranks_and_the_model_list(self) -> None:
        (self.home / ".techsara-cluster" / "compose.qwen4.yaml").write_text("", encoding="utf-8")
        result, calls = self._run("status")
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("ps", self._compose_calls(calls)[0].split())
        self.assertEqual({line.split(" ", 1)[0] for line in self._compose_calls(calls)}, {"head", "worker"})
        self.assertIn('"Qwen/Qwen4-35B-A3B-FP8"', result.stdout)
        self.assertIn("ALT_MAIN_BASE_URL names this engine", result.stdout)


if __name__ == "__main__":
    unittest.main()
