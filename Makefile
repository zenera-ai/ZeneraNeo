# make patch | make minor — bump every package, push the tag, wait until npm serves the new version.

SHELL := /bin/bash

.PHONY: patch minor

# Waits until EVERY package is `latest` (promote carries on after one fails, so the last
# package alone proves nothing): the release is published under `next` and only the promote
# job moves `latest`, so "released" means users get it. A promote that stops half-way shows
# here as a timeout naming the stuck packages; see the Release workflow and `release.mjs status`.
patch minor:
	npm run release:check
	npm run release -- $@
	@set -e; \
	tag=$$(git describe --tags --exact-match HEAD); version=$${tag#v}; \
	git push origin HEAD "refs/tags/$$tag"; \
	names=(); \
	for dir in $$(node scripts/release.mjs workspaces --paths); do \
		names+=("$$(node -p "require('./$$dir/package.json').name")"); \
	done; \
	start=$$SECONDS; \
	while :; do \
		pending=(); \
		for name in "$${names[@]}"; do \
			[ "$$(npm view "$$name" dist-tags.latest --prefer-online 2>/dev/null)" = "$$version" ] || pending+=("$$name"); \
		done; \
		[ $${#pending[@]} -eq 0 ] && break; \
		elapsed=$$((SECONDS - start)); \
		if [ $$elapsed -ge 1200 ]; then echo "gave up after 20m - check the Release workflow on GitHub"; exit 1; fi; \
		echo "waiting for $$version to become latest on npm ($${elapsed}s): $${pending[*]}"; \
		sleep 15; \
	done; \
	echo "released $$tag"
