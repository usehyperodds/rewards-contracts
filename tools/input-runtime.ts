import { type Address, type Hex, pad, toHex } from "viem";
import rewards from "../artifacts/rewards.json";

export const INPUT_LOG_ABI = [
  {
    type: "function",
    name: "accept",
    inputs: [
      {
        name: "week",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "commitment",
        type: "bytes32",
        internalType: "bytes32",
      },
      {
        name: "validAfter",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "validUntil",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [
      {
        name: "sequence",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "chainId",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
        internalType: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "firstWeek",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "policyHash",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "bytes32",
        internalType: "bytes32",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "publishCard",
    inputs: [
      {
        name: "week",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "cardHash",
        type: "bytes32",
        internalType: "bytes32",
      },
      {
        internalType: "uint64",
        name: "validAfter",
        type: "uint64",
      },
      {
        internalType: "uint64",
        name: "validUntil",
        type: "uint64",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "publisher",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "address",
        internalType: "address",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "receiptHash",
    inputs: [
      {
        name: "signedBatchDigest",
        type: "bytes32",
        internalType: "bytes32",
      },
      {
        name: "signature",
        type: "bytes",
        internalType: "bytes",
      },
      {
        name: "salt",
        type: "bytes32",
        internalType: "bytes32",
      },
    ],
    outputs: [
      {
        name: "",
        type: "bytes32",
        internalType: "bytes32",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "recorded",
    inputs: [
      {
        name: "week",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "commitment",
        type: "bytes32",
        internalType: "bytes32",
      },
    ],
    outputs: [
      {
        name: "",
        type: "bool",
        internalType: "bool",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "rounds",
    inputs: [
      {
        name: "week",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    outputs: [
      {
        name: "cardHash",
        type: "bytes32",
        internalType: "bytes32",
      },
      {
        name: "head",
        type: "bytes32",
        internalType: "bytes32",
      },
      {
        name: "count",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "updateCutoffs",
    inputs: [
      {
        name: "week",
        type: "uint64",
        internalType: "uint64",
      },
      {
        name: "commitment",
        type: "bytes32",
        internalType: "bytes32",
      },
      {
        internalType: "uint64",
        name: "validAfter",
        type: "uint64",
      },
    ],
    outputs: [
      {
        name: "sequence",
        type: "uint64",
        internalType: "uint64",
      },
    ],
    stateMutability: "nonpayable",
  },
  {
    type: "event",
    name: "Accepted",
    inputs: [
      {
        name: "week",
        type: "uint64",
        indexed: true,
        internalType: "uint64",
      },
      {
        name: "sequence",
        type: "uint64",
        indexed: true,
        internalType: "uint64",
      },
      {
        name: "commitment",
        type: "bytes32",
        indexed: true,
        internalType: "bytes32",
      },
      {
        name: "head",
        type: "bytes32",
        indexed: false,
        internalType: "bytes32",
      },
    ],
    anonymous: false,
  },
  {
    type: "event",
    name: "CardPublished",
    inputs: [
      {
        name: "week",
        type: "uint64",
        indexed: true,
        internalType: "uint64",
      },
      {
        name: "cardHash",
        type: "bytes32",
        indexed: true,
        internalType: "bytes32",
      },
    ],
    anonymous: false,
  },
  {
    type: "event",
    name: "CutoffsUpdated",
    inputs: [
      {
        name: "week",
        type: "uint64",
        indexed: true,
        internalType: "uint64",
      },
      {
        name: "sequence",
        type: "uint64",
        indexed: true,
        internalType: "uint64",
      },
      {
        name: "commitment",
        type: "bytes32",
        indexed: true,
        internalType: "bytes32",
      },
      {
        name: "head",
        type: "bytes32",
        indexed: false,
        internalType: "bytes32",
      },
    ],
    anonymous: false,
  },
] as const;

export function inputLogRuntime(config: {
  publisher: Address;
  policyHash: Hex;
  firstWeek: bigint;
  chainId: bigint;
}): Hex {
  const contracts = rewards.contracts as unknown as Record<
    string,
    { deployedBytecode: Hex; immutables: Record<string, { start: number; length: number }[]> }
  >;
  const artifact = contracts.RewardInputLog;
  if (!artifact) throw new Error("The RewardInputLog release artifact is unavailable.");
  const values: Record<string, Hex> = {
    publisher: config.publisher,
    policyHash: config.policyHash,
    firstWeek: toHex(config.firstWeek),
    chainId: toHex(config.chainId),
  };
  if (Object.keys(artifact.immutables).sort().join() !== Object.keys(values).sort().join())
    throw new Error("The RewardInputLog immutable layout differs.");
  let runtime = artifact.deployedBytecode;
  for (const [name, ranges] of Object.entries(artifact.immutables))
    for (const range of ranges) {
      if (range.length !== 32) throw new Error("Unexpected immutable width.");
      const offset = 2 + range.start * 2;
      runtime =
        `${runtime.slice(0, offset)}${pad(values[name]!, { size: 32 }).slice(2)}${runtime.slice(offset + 64)}` as Hex;
    }
  return runtime;
}
