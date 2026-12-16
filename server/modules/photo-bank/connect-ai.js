import { modelId } from "./gateway.js";

let value = "";
for await (const chunk of process.stdin) value += chunk;
try {
  const response = await fetch("http://127.0.0.1:8792/connect", {
    method: "POST",
    body: value.trim(),
    redirect: "error",
    signal: AbortSignal.timeout(100000),
  });
  value = "";
  const result = await response.json();
  if (!response.ok || result.model !== modelId || !result.ok) {
    console.error(
      "AI_CHECK_FAILED",
      /^[A-Z_0-9]{1,32}$/.test(result.code) ? result.code : "BAD_RESPONSE",
    );
    process.exitCode = 1;
  } else console.log("AI_TEXT_OK", modelId);
} catch {
  console.error("AI_CHECK_FAILED LOCAL_CONNECTION");
  process.exitCode = 1;
}
