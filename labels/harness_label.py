"""One labelling question through the harness runtime (CGQA_HARNESS, roles.call):
a read-only, repo-scoped tool loop on the LiteLLM gateway, for labellers only reachable there.

Usage: python3 labels/harness_label.py <model> <repo dir> <prompt file> [expect_deployment]
       python3 labels/harness_label.py --tools <repo dir>   prints the tool names it gives a labeller (JSON list)
Env: HARNESS_GATEWAY_KEY (the gateway key), optional HARNESS_GATEWAY. PYTHONPATH must hold the
harness checkout. Prints one JSON object: {text, served_by, forced, tool_calls}. An empty reply, or one that another
deployment served, is printed too, as a text that says so and holds no answer: the model was asked. Any other failure exits 1.
"""
import json
import sys

from harness import roles

if sys.argv[1] == "--tools":
    print(json.dumps([t.name for t in roles.read_only_repo_tools(sys.argv[2])]))
    sys.exit(0)

model, repo, prompt_file = sys.argv[1:4]
expect = sys.argv[4] if len(sys.argv) > 4 else None
try:
    reply = roles.call(
        "scout",
        "You label call sites for a code-graph accuracy study. Use the tools to read the repository; never guess when you can check.",
        open(prompt_file, encoding="utf-8").read(),
        model=model,
        tools=roles.read_only_repo_tools(repo),
        max_turns=30,
        max_tokens=16384,  # Kimi-K3 spends 4k+ reasoning tokens on hard sites; 4096 left 12% unanswered
        timeout=600,
        expect_deployment=expect,
    )
except roles.RoleError as e:
    if not isinstance(e, roles.FallbackError) and "returned empty content" not in str(e):
        raise
    print(json.dumps({"text": f"no answer: {e}", "served_by": [], "forced": False, "tool_calls": 0, "tokens": None, "cost": None}))
    sys.exit(0)
print(json.dumps({"text": reply.content, "served_by": reply.served_by_turns, "forced": reply.forced, "tool_calls": reply.tool_calls,
                  "tokens": [reply.prompt_tokens, reply.completion_tokens], "cost": reply.cost}))
