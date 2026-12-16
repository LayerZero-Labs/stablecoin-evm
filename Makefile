include .env
export

GREEN := \033[0;32m
RESET := \033[0m
SOURCIFY_FORGE ?= forge

.PHONY: d deploy-verify deploy verify gen-info gen verify-mainnet clean-verification-artifacts full-verify

# fill the rpc url and etherscan api key
# !need to  test the scripts and fix them on the next deployment
d:
	forge script scripts/deploy/deploy-fiat-token.s.sol --gas-estimate-multiplier $(GAS_MULTIPLIER) --rpc-url $(RPC_URL) -vvvv

deploy-verify:
ifeq ($(VERIFIER),sourcify)
	@printf '%s\n' "$$Chain" | grep -Eq '^[a-z0-9][a-z0-9_-]*$$' || { echo "Usage: make deploy-verify Chain=<chain-name>"; exit 1; }
	@"$$SOURCIFY_FORGE" verify-contract --help | grep -q -- '--creation-transaction-hash' || { echo "Set SOURCIFY_FORGE to a Forge binary with Sourcify v2 support (v1.8.3 or newer)"; exit 1; }
	@chain_id=$$(cast chain-id --rpc-url "$$RPC_URL") && \
		if [ "$$Chain" = telcoin ] && [ "$$chain_id" != 731 ]; then echo "Expected Telcoin mainnet (731), got chain $$chain_id"; exit 1; fi
	forge script scripts/deploy/deploy-fiat-token.s.sol -vvvv --gas-estimate-multiplier $(GAS_MULTIPLIER) --rpc-url $(RPC_URL) --broadcast --slow
	@$(MAKE) --no-print-directory gen-info
	@$(MAKE) --no-print-directory verify
else
	forge script scripts/deploy/deploy-fiat-token.s.sol -vvvv --gas-estimate-multiplier $(GAS_MULTIPLIER) --rpc-url $(RPC_URL) --etherscan-api-key $(ETHERSCAN_KEY) --verifier $(VERIFIER) --verify --verifier-url $(VERIFIER_URL) --broadcast
endif

deploy:
	forge script scripts/deploy/deploy-fiat-token.s.sol -vvvv --rpc-url $(RPC_URL) --broadcast

verify:
ifeq ($(VERIFIER),sourcify)
	@printf '%s\n' "$$Chain" | grep -Eq '^[a-z0-9][a-z0-9_-]*$$' || { echo "Usage: make verify Chain=<chain-name>"; exit 1; }
	@# Forge reads the older deployment cache before falling back to the explicit compiler settings below.
	@set -eu; \
		manifest="deployments/$$Chain.json"; \
		test -f "$$manifest" || { echo "Missing $$manifest. Run make gen-info Chain=$$Chain first."; exit 1; }; \
		rpc_url=$$(jq -er '.rpcUrl | strings' "$$manifest"); \
		chain_id=$$(cast chain-id --rpc-url "$$rpc_url"); \
		if [ "$$Chain" = telcoin ] && [ "$$chain_id" != 731 ]; then echo "Expected Telcoin mainnet (731), got chain $$chain_id"; exit 1; fi; \
		verifier_url=$${VERIFIER_URL:-https://sourcify.dev/server/}; \
		for target in \
			contracts/util/SignatureChecker.sol:SignatureChecker \
			contracts/v2/FiatTokenV2_2.sol:FiatTokenV2_2 \
			contracts/v1/FiatTokenProxy.sol:FiatTokenProxy \
			node_modules/@openzeppelin/contracts/proxy/ProxyAdmin.sol:ProxyAdmin; do \
			contract=$${target##*:}; \
			address=$$(jq -er --arg contract "$$contract" '.[$$contract].contractAddress | strings' "$$manifest"); \
			creation_tx=$$(jq -er --arg contract "$$contract" '.[$$contract].contractCreationTxHash | strings' "$$manifest"); \
			RUST_LOG="$${RUST_LOG:+$$RUST_LOG,}foundry_compilers::cache=off" \
				"$$SOURCIFY_FORGE" verify-contract --chain "$$chain_id" "$$address" "$$target" \
				--compiler-version 0.6.12+commit.27d51765 --evm-version istanbul \
				--verifier sourcify --verifier-url "$${verifier_url%/}/" \
				--creation-transaction-hash "$$creation_tx" --watch; \
		done
else
	forge verify-contract --rpc-url $(RPC_URL) $(ADDRESS) contracts/v2/FiatTokenV2_2.sol:FiatTokenV2_2 --etherscan-api-key $(ETHERSCAN_KEY) --verifier-url $(VERIFIER_URL) --watch
endif

gen-info:
	@node ./scripts/deploy/generate-deployment-info.js

gen:
	@cat artifacts/foundry/SignatureChecker.sol/SignatureChecker.json | jq -jr '.rawMetadata' > verification_artifacts/SignatureChecker.json
	@cat artifacts/foundry/FiatTokenProxy.sol/FiatTokenProxy.json | jq -jr '.rawMetadata' > verification_artifacts/FiatTokenProxy.json
	@cat artifacts/foundry/FiatTokenV2_2.sol/FiatTokenV2_2.json | jq -jr '.rawMetadata' > verification_artifacts/FiatTokenV2_2.json

# Remove generated verification files while preserving the input template.
clean-verification-artifacts:
	@test -f verification_artifacts/input.template.json
	@find verification_artifacts -type f ! -name 'input.template.json' -exec rm -f {} +

full-verify:
	@# 1. Validate the chain name.
	@printf '%s\n' "$$Chain" | grep -Eq '^[a-z0-9][a-z0-9_-]*$$' || { echo "Usage: make full-verify Chain=<chain-name>"; exit 1; }

	@# 2. Check that the required files exist.
	@test -f "deployments/$$Chain.json" || { echo "Deployment file not found: deployments/$$Chain.json"; exit 1; }
	@test -f verification_artifacts/input.template.json || { echo "Template file not found: verification_artifacts/input.template.json"; exit 1; }

	@# 3. Copy the deployment information to the verification input.
	@printf '$(GREEN)Copying chain info ...$(RESET)\n'
	@cp "deployments/$$Chain.json" verification_artifacts/input.json

	@# 4. Generate the contract metadata files.
	@printf '$(GREEN)Generating artifacts ...$(RESET)\n'
	@$(MAKE) --no-print-directory gen

	@# 5. Run the mainnet verification scripts.
	@$(MAKE) --no-print-directory verify-mainnet

	@# 6. Remove the generated verification files.
	@printf '$(GREEN)Cleaning up generated files ...$(RESET)\n'
	@$(MAKE) --no-print-directory clean-verification-artifacts

verify-mainnet:
	@yarn --silent hardhat run scripts/verifyBridgedTokenBytecode.ts --network mainnet
	@yarn --silent hardhat run scripts/verifyProxySlotImplementation.ts --network mainnet
