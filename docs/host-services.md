# Host model services: Whisper and the local LLM

Docker on macOS has no Metal GPU. The models run on the host (the Mac mini), not in compose.
The devcontainer reaches them over the LAN. Agents and spikes run in the devcontainer shell, so
the URLs are in `.devcontainer/.env` (template: `.devcontainer/.env.example`).

| Variable | Service |
|---|---|
| `WHISPER_URL` | whisper.cpp `whisper-server`, model `ggml-large-v3-turbo`, Metal. Example: `http://192.168.1.50:8080`. |
| `LLM_URL` | The local-model server of the host (Ollama, LM Studio or MLX). The NS spike sets it. Empty means not set up. |

The LAN IP is in the env file. When the host IP changes, change only `.devcontainer/.env`, then
rebuild the container: `--env-file` reads the file only when the container is created.
Under Colima, `host.docker.internal` also resolves to the host and reaches `WHISPER_URL`.

Port 8080 of the host is not port 8080 of the container. A service in the container can use
`localhost:8080` and not conflict with Whisper.

## Check

`make host-check` sends one request to each URL that is set, with a short timeout
(`HOST_TIMEOUT`, 3 s). It prints `reachable`, `unreachable` or `not set` for each URL. It
always exits 0.

## Whisper

```sh
curl -s "$WHISPER_URL/inference" -F file=@clip.m4a -F response_format=json
# {"text": "..."}
```

`--convert` is on, so `.mp4`, `.m4a` and `.mov` are accepted. The language is auto.

The endpoint is not OpenAI-compatible: there is no `/v1/audio/transcriptions`. If a client needs
that path, `install-whisper.sh` and `WHISPER.md` on the host tell how to add `--inference-path`.

## Clients

- Read the URL from the env. Do not write a host IP in code.
- An unset URL, a connection error, a timeout and a non-2xx answer each make the service
  "unavailable". Do not return an empty transcript or an empty completion for them: an empty
  text then reads as "the clip has no speech" (§3.2 of the review lens,
  `docs/agents/review-lens.md` of the `WT` bundle).
- Show "unavailable" to the user, and keep it apart from a real empty result.
