const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { setTimeout: delay } = require("timers/promises");
const { isAddress, isHexString, keccak256 } = require("ethers");
const {
  validateChainName,
  validateRpcUrl,
} = require("./generate-deployment-info");

const ROOT = path.resolve(__dirname, "../..");
const SOURCIFY_URL = "https://sourcify.dev/server";
const CONTRACTS = [
  "SignatureChecker",
  "FiatTokenV2_2",
  "FiatTokenProxy",
  "ProxyAdmin",
];

function getChainId(chainName, rpcUrl) {
  validateRpcUrl(rpcUrl);
  const chainId = execFileSync("cast", ["chain-id", "--rpc-url", rpcUrl], {
    encoding: "utf8",
    timeout: 30000,
  }).trim();
  if (chainName === "telcoin" && chainId !== "731") {
    throw new Error(`Expected Telcoin mainnet (731), got chain ${chainId}`);
  }
  return chainId;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
}

function verificationInput(name, creationTransactionHash) {
  const artifact = readJson(`artifacts/foundry/${name}.sol/${name}.json`);
  const metadata = JSON.parse(artifact.rawMetadata);
  const { compilationTarget, ...settings } = metadata.settings;
  const [[sourcePath, contractName]] = Object.entries(compilationTarget);
  const sources = {};
  for (const [source, { keccak256: expectedHash }] of Object.entries(
    metadata.sources
  )) {
    const file = path.resolve(ROOT, source);
    if (!file.startsWith(ROOT + path.sep)) {
      throw new Error(`Source path outside the project: ${source}`);
    }
    const content = fs.readFileSync(file);
    if (keccak256(content) !== expectedHash) {
      throw new Error(`Source differs from the deployment artifact: ${source}`);
    }
    sources[source] = { content: content.toString("utf8") };
  }

  return {
    stdJsonInput: { language: metadata.language, sources, settings },
    compilerVersion: metadata.compiler.version,
    contractIdentifier: `${sourcePath}:${contractName}`,
    creationTransactionHash,
  };
}

async function request(route, options) {
  const response = await fetch(SOURCIFY_URL + route, {
    ...options,
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json().catch(() => null);
  if (!result || (!response.ok && result.customCode !== "already_verified")) {
    throw new Error(
      `Sourcify HTTP ${response.status}: ${
        result?.message ?? response.statusText
      }`
    );
  }
  return result;
}

async function verify(chainId, name, contractAddress, input) {
  const submission = await request(`/v2/verify/${chainId}/${contractAddress}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (submission.customCode === "already_verified") {
    console.log(`${name} is already verified: ${contractAddress}`);
    return;
  }
  if (!submission.verificationId) {
    throw new Error(`Sourcify did not return a verification ID for ${name}`);
  }

  const matches = ["exact_match", "match"];
  const { verificationId } = submission;
  for (let attempt = 0; attempt < 30; attempt++) {
    const status = await request(`/v2/verify/${verificationId}`);
    if (status.isJobCompleted) {
      const { creationMatch, runtimeMatch } = status.contract ?? {};
      if (
        status.error ||
        !matches.includes(creationMatch) ||
        !matches.includes(runtimeMatch)
      ) {
        throw new Error(
          `${name}: ${
            status.error?.message ??
            "Creation and runtime bytecode did not both match"
          }`
        );
      }
      console.log(`Verified ${name}: ${contractAddress}`);
      return;
    }
    await delay(2000);
  }
  throw new Error(`Sourcify job still pending for ${name}: ${verificationId}`);
}

async function main() {
  const chainName = process.env.Chain;
  validateChainName(chainName);
  if (process.argv.includes("--check")) {
    const chainId = getChainId(chainName, process.env.RPC_URL);
    const chains = await request("/chains");
    if (
      !chains.some(
        (chain) => String(chain.chainId) === chainId && chain.supported
      )
    ) {
      throw new Error(`Sourcify does not support chain ${chainId}`);
    }
    return;
  }

  const deployment = readJson(`deployments/${chainName}.json`);
  const chainId = getChainId(chainName, deployment.rpcUrl);
  const inputs = CONTRACTS.map((name) => {
    const entry = deployment[name];
    if (
      !isAddress(entry?.contractAddress) ||
      !isHexString(entry?.contractCreationTxHash, 32)
    ) {
      throw new Error(`Missing address or creation transaction for ${name}`);
    }
    return {
      name,
      entry,
      input: verificationInput(name, entry.contractCreationTxHash),
    };
  });

  for (const { name, entry, input } of inputs) {
    await verify(chainId, name, entry.contractAddress, input);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
