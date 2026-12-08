.PHONY: install check typecheck test audit docs demo bench seed start worker costs backup clean doctor

install:
	npm ci

check: typecheck test docs audit

typecheck:
	npm run typecheck

test:
	npm test

audit:
	npm audit --omit=dev

docs:
	npm run docs:check

demo:
	npm run seed
	@echo "Run 'make start' and 'make worker' in two terminals, then open http://localhost:8787"

bench:
	npm run bench

seed:
	npm run seed

start:
	npm run start

worker:
	npm run worker

costs:
	npm run costs

doctor:
	npm run doctor

backup:
	npm run backup

clean:
	rm -rf data coverage
