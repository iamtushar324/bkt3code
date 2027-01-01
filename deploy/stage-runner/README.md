# Stage hub test runner

> **T3-CUSTOM(stage):** A second T3 server on dev-server-1. It exists to test the
> [hub](../../docs/operations/hub.md) on stage. It is not a place for real work.

- Domain: `https://stagerunner.dev.beknown.live`
- systemd service: `t3-stage-runner.service` (port 18088, at most 2 GB of memory)
- State: `/home/ubuntu/.t3/stage-runner`. It started empty. Never put a copy of bkt3's database here.
- Build: the one stage runs. A stage deploy restarts both.

```bash
install -d -m 0700 /home/ubuntu/.t3/stage-runner
sudo install -m 0644 deploy/stage-runner/t3-stage-runner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now t3-stage-runner.service
deploy/stage-runner/proxy.sh
```

Then follow [the hub page](../../docs/operations/hub.md#add-a-runner) from step 2: sign in, turn on
**Require Clerk identity**, and link it. Without that setting the hub does not use the runner.

Stop it with `sudo systemctl stop t3-stage-runner.service` to see what the hub does when a runner fails.
Remove it with `sudo systemctl disable --now t3-stage-runner.service` and
`sudo docker service rm stage-runner-proxy`.
