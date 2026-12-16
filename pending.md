# Pending — `/usage` command (`feature/usage-command`)

- [x] Gateway side: `monitoring-miku` service key minted; hash added to `SERVICE_KEYS` and
      `monitoring-miku` added to `USAGE_READERS` on the `thebooleanjulian-llm` Worker.
      Verified: `GET https://llm.thebooleanjulian.dev/v1/usage/summary` returns 200 with the key.
- [ ] In the bot's env (Zeabur dashboard → monitoring-miku → Variables) set `LLM_GATEWAY_KEY` to the
      `monitoring-miku` tbj-llm service key. The key was copied to the clipboard when minted (it is not
      stored anywhere on disk). `LLM_GATEWAY_URL` defaults to `https://llm.thebooleanjulian.dev`.
      Changing a Zeabur variable redeploys the service.
- [ ] In Telegram (as owner): send `/usage` and `/usage 7`.
