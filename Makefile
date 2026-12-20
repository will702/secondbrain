.PHONY: help dev db api gateway workers web test test-gateway eval lint client dist dist-stage dist-app dist-dmg dist-check smoke

help:
	@echo "dev          — start all services (database, Go gateway, API, workers, web) in one command"
	@echo "db           — start Postgres+pgvector (docker compose)"
	@echo "gateway      — build and run Go high-performance gateway (:8000 -> :8001)"
	@echo "api          — run FastAPI dev server"
	@echo "workers      — run background job workers"
	@echo "web          — run Next.js dev server"
	@echo "test         — run API + Go gateway test suites"
	@echo "test-gateway — run Go gateway test suite"
	@echo "eval         — run AI evaluation suite (needs live LLM)"
	@echo "lint         — ruff check"
	@echo "client       — regenerate typed TS client from OpenAPI"
	@echo "dist-stage   — build all packaging inputs (postgres, web, backend, ai-payload)"
	@echo "dist-app     — assemble dist/SecondBrain.app from staged inputs"
	@echo "dist-dmg     — package dist/SecondBrain.dmg (signs if SIGN_IDENTITY is set)"
	@echo "dist         — full pipeline: stage + app + dmg + smoke"
	@echo "dist-check   — end-to-end gate on the assembled app (SKIP_AI=1 to skip AI)"

dev:
	@node scripts/start-all.mjs

db:
	docker compose up -d

gateway:
	cd apps/gateway && go run ./cmd/secondbrain-gateway --port 8000 --upstream http://127.0.0.1:8001

api:
	cd apps/api && uv run uvicorn app.main:app --reload --port 8000

workers:
	cd apps/api && uv run python -m app.workers.runner

web:
	cd apps/web && pnpm dev

test:
	cd apps/api && uv run pytest -q
	cd apps/gateway && go test -v ./...

test-gateway:
	cd apps/gateway && go test -v ./...

eval:
	cd apps/api && uv run python -m evals.run

lint:
	cd apps/api && uv run ruff check app tests

client:
	cd apps/api && uv run python -c "import app.main; import json; print(json.dumps(app.main.app.openapi()))" > /tmp/openapi.json
	cd apps/web && pnpm openapi

dist-stage:
	./scripts/package/build-postgres.sh
	cd apps/web && pnpm build
	./scripts/package/build-local-ai.sh
	./scripts/package/build-backend.sh

dist-app:
	./scripts/package/build-app.sh

dist-dmg:
	./scripts/package/package-dmg.sh

smoke:
	./scripts/package/smoke-backend.sh

dist: dist-stage dist-app dist-dmg smoke
	@echo "dist complete: dist/SecondBrain.dmg"

dist-check: dist-app
	./scripts/package/dist-check.sh
