const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { getCreate2Address, isHexString, keccak256 } = require("ethers");

const CREATE2_DEPLOYER = "0x4e59b44847b379578588920ca78fbf26c0b4956c";
const SIGNATURE_CHECKER_LINK =
  "contracts/util/SignatureChecker.sol:SignatureChecker:";

function fail(message) {
  throw new Error(message);
}

function requireArray(value, name) {
  if (!Array.isArray(value)) {
    fail(`The broadcast is missing the ${name} array`);
  }

  return value;
}

function validateRpcUrl(rpcUrl) {
  let parsedUrl;

  try {
    parsedUrl = new URL(rpcUrl);
  } catch {
    fail("RPC_URL must be a valid URL");
  }

  if (
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.search ||
    parsedUrl.hash
  ) {
    fail(
      "RPC_URL must be a public URL without credentials or query parameters"
    );
  }
}

function creationReceiptAddress(transaction, receipt) {
  if (transaction.transactionType === "CREATE") {
    return receipt.contractAddress;
  }

  const { to, input } = transaction.transaction ?? {};
  if (
    to?.toLowerCase() !== CREATE2_DEPLOYER ||
    receipt.to?.toLowerCase() !== CREATE2_DEPLOYER ||
    !isHexString(input, true) ||
    input.length <= 66
  ) {
    return;
  }

  // The deployer takes a 32-byte salt followed by the initcode and reverts
  // if CREATE2 fails. The outer receipt has no contractAddress field.
  const salt = input.slice(0, 66);
  const initcode = `0x${input.slice(66)}`;
  return getCreate2Address(CREATE2_DEPLOYER, salt, keccak256(initcode));
}

function isCreationFor(transaction, contractName) {
  return (
    transaction.contractName === contractName &&
    (transaction.transactionType === "CREATE" ||
      transaction.transactionType === "CREATE2")
  );
}

function matchesCreationReceipt(transaction, receipt) {
  if (
    receipt.status !== "0x1" ||
    typeof receipt.transactionHash !== "string" ||
    receipt.transactionHash.toLowerCase() !== transaction.hash.toLowerCase()
  ) {
    return false;
  }

  const receiptAddress = creationReceiptAddress(transaction, receipt);
  return (
    typeof receiptAddress === "string" &&
    receiptAddress.toLowerCase() === transaction.contractAddress.toLowerCase()
  );
}

function successfulCreation(transactions, receipts, contractName) {
  const matchingTransactions = transactions.filter((transaction) =>
    isCreationFor(transaction, contractName)
  );

  if (matchingTransactions.length !== 1) {
    fail(`Expected one creation transaction for ${contractName}`);
  }

  const transaction = matchingTransactions[0];
  const transactionHash = transaction.hash;
  const contractAddress = transaction.contractAddress;

  if (
    typeof transactionHash !== "string" ||
    typeof contractAddress !== "string"
  ) {
    fail(`Invalid creation transaction for ${contractName}`);
  }

  const matchingReceipts = receipts.filter((receipt) =>
    matchesCreationReceipt(transaction, receipt)
  );

  if (matchingReceipts.length !== 1) {
    fail(`Missing successful creation receipt for ${contractName}`);
  }

  return {
    contractAddress,
    contractCreationTxHash: transactionHash,
  };
}

function signatureCheckerCreation(broadcast, previousBroadcasts) {
  const contractName = "SignatureChecker";
  if (broadcast.transactions.some((tx) => isCreationFor(tx, contractName))) {
    return successfulCreation(
      broadcast.transactions,
      broadcast.receipts,
      contractName
    );
  }

  // Forge reuses the deterministic library if an earlier run deployed it.
  const linkedAddress = broadcast.libraries
    ?.find((library) => library.startsWith(SIGNATURE_CHECKER_LINK))
    ?.slice(SIGNATURE_CHECKER_LINK.length)
    .toLowerCase();

  if (!linkedAddress) {
    fail(`Missing the linked ${contractName} address in the broadcast`);
  }

  for (const previous of previousBroadcasts) {
    const transactions = previous.transactions.filter(
      (tx) =>
        isCreationFor(tx, contractName) &&
        tx.contractAddress?.toLowerCase() === linkedAddress &&
        typeof tx.hash === "string" &&
        previous.receipts.some((receipt) => matchesCreationReceipt(tx, receipt))
    );
    if (transactions.length > 0) {
      return successfulCreation(transactions, previous.receipts, contractName);
    }
  }

  fail(
    `No confirmed creation of linked ${contractName} ${linkedAddress} in earlier broadcasts`
  );
}

function buildDeploymentInfo(broadcast, rpcUrl, previousBroadcasts = []) {
  const transactions = requireArray(broadcast.transactions, "transactions");
  const receipts = requireArray(broadcast.receipts, "receipts");
  const pending = requireArray(broadcast.pending, "pending");

  if (pending.length !== 0) {
    fail("The broadcast still has pending transactions");
  }

  if (transactions.length !== receipts.length) {
    fail("Not every broadcast transaction has a receipt");
  }

  if (receipts.some((receipt) => receipt.status !== "0x1")) {
    fail("The broadcast contains a failed transaction");
  }

  return {
    SignatureChecker: signatureCheckerCreation(broadcast, previousBroadcasts),
    FiatTokenV2_2: successfulCreation(transactions, receipts, "FiatTokenV2_2"),
    FiatTokenProxy: successfulCreation(
      transactions,
      receipts,
      "FiatTokenProxy"
    ),
    ProxyAdmin: successfulCreation(transactions, receipts, "ProxyAdmin"),
    rpcUrl,
  };
}

function* getPreviousBroadcasts(broadcastDirectory, latest) {
  for (const name of fs.readdirSync(broadcastDirectory)) {
    if (!/^run-\d+\.json$/.test(name)) continue;

    const broadcast = JSON.parse(
      fs.readFileSync(path.join(broadcastDirectory, name), "utf8")
    );
    if (
      broadcast.chain === latest.chain &&
      broadcast.timestamp < latest.timestamp
    ) {
      yield broadcast;
    }
  }
}

function main() {
  const chainName = process.env.Chain;
  const rpcUrl = process.env.RPC_URL;

  if (!chainName) {
    fail("Usage: make gen-info Chain=<chain-name>");
  }

  if (!/^[a-z0-9][a-z0-9_-]*$/.test(chainName)) {
    fail(`Invalid chain name: ${chainName}`);
  }

  if (!rpcUrl) {
    fail("RPC_URL must be set in .env");
  }

  validateRpcUrl(rpcUrl);

  const repoRoot = path.resolve(__dirname, "../..");
  const chainId = execFileSync("cast", ["chain-id", "--rpc-url", rpcUrl], {
    encoding: "utf8",
    timeout: 30000,
  }).trim();
  const broadcastFile = path.join(
    repoRoot,
    "broadcast",
    "deploy-fiat-token.s.sol",
    chainId,
    "run-latest.json"
  );

  let broadcastContents;

  try {
    broadcastContents = fs.readFileSync(broadcastFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      fail(`Broadcast file not found: ${broadcastFile}`);
    }

    throw error;
  }

  const broadcast = JSON.parse(broadcastContents);
  const deploymentInfo = buildDeploymentInfo(
    broadcast,
    rpcUrl,
    getPreviousBroadcasts(path.dirname(broadcastFile), broadcast)
  );
  const output = `${JSON.stringify(deploymentInfo, null, 2)}\n`;
  const deploymentFile = path.join(
    repoRoot,
    "deployments",
    `${chainName}.json`
  );

  fs.writeFileSync(deploymentFile, output);

  console.log(`Generated ${path.relative(repoRoot, deploymentFile)}`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

module.exports = { buildDeploymentInfo, validateRpcUrl };
