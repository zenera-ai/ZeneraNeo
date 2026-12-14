Set-Location (Join-Path $PSScriptRoot "..")
$env:OPENAI_API_KEY = "ollama"
$env:OPENAI_BASE_URL = "http://127.0.0.1:11434/v1"
$env:ZEN_DASH_PROJECTS = "dashboard/local-ai-review"
node dashboard/server.mjs
