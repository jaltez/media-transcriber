import { GGUF_FILE_TYPES, type GgufHeader } from "./gguf.js";

export const GGUF_QUANTS = ["F32", "F16", "BF16", "Q8_0", "Q6_K", "Q5_K_M", "Q4_K_M"] as const;

export type GgufQuant = (typeof GGUF_QUANTS)[number];

/** One official GGUF build of a model, identified by its exact size and hash */
export interface ModelArtifact {
  quant: GgufQuant;
  /** File name in the source repository and in media-transcriber's own cache */
  file: string;
  bytes: number;
  sha256: string;
}

export interface CatalogModel {
  /** media-transcriber model id, the value passed to `-m` */
  id: string;
  displayName: string;
  /** `general.architecture` and `general.name` in the GGUF header of these weights */
  architecture: string;
  ggufName: string;
  /** Hugging Face repository that publishes the GGUF files */
  repo: string;
  /** Quantization downloaded when no local copy exists */
  defaultQuant: GgufQuant;
  artifacts: ModelArtifact[];
}

const HF_BASE = "https://huggingface.co";

/**
 * The models the transcribe-cpp backend runs, with the official GGUF builds
 * from handy-computer (the engine's publisher). Sizes and SHA-256 digests are
 * the Hugging Face LFS metadata of each file; they let a local copy be
 * recognized, and a download be verified, without a catalogue lookup online.
 */
export const CATALOG_MODELS: CatalogModel[] = [
  {
    id: "cohere-transcribe-2.0",
    displayName: "Cohere Transcribe 2.0 (2B)",
    architecture: "cohere_v2",
    ggufName: "Cohere Transcribe 2.0",
    repo: "handy-computer/cohere-transcribe-2.0-gguf",
    defaultQuant: "Q8_0",
    artifacts: [
      { quant: "BF16", file: "cohere-transcribe-2.0-BF16.gguf", bytes: 4343263616, sha256: "d8d3d340370814d4b1d0cf768cb3a7ea9aa47902b978f9108d413a1714e5cd96" },
      { quant: "F16", file: "cohere-transcribe-2.0-F16.gguf", bytes: 4343263616, sha256: "f5a2c13d6c99ec4f86a9107c997b776bb025c934f4b517985b409b26e8bee3f2" },
      { quant: "Q8_0", file: "cohere-transcribe-2.0-Q8_0.gguf", bytes: 2352361856, sha256: "5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca" },
      { quant: "Q6_K", file: "cohere-transcribe-2.0-Q6_K.gguf", bytes: 1838045568, sha256: "917dce43b6fa76512bb33d1beb80b67e626e578b0fb7791639bf3de2ffb08f09" },
      { quant: "Q5_K_M", file: "cohere-transcribe-2.0-Q5_K_M.gguf", bytes: 1660023168, sha256: "dc4636fdfaee6f073eedc9f596277571b0d8ae978d5cb350aea1b68f9b1d6c72" },
      { quant: "Q4_K_M", file: "cohere-transcribe-2.0-Q4_K_M.gguf", bytes: 1404711296, sha256: "27ce7f9d9a69bf00353e8d69a17a4a79f070fad993a3e836ab76514589da8890" },
    ],
  },
  {
    id: "cohere-transcribe-2.0-nano",
    displayName: "Cohere Transcribe 2.0 Nano (450M)",
    architecture: "cohere_v2",
    ggufName: "Cohere Transcribe 2.0 nano",
    repo: "handy-computer/cohere-transcribe-2.0-nano-gguf",
    defaultQuant: "Q8_0",
    artifacts: [
      { quant: "BF16", file: "cohere-transcribe-2.0-nano-BF16.gguf", bytes: 941902880, sha256: "990033e5cfc4c819748a7e639e7febd901fa07e29708828a89d638411eb814c8" },
      { quant: "F16", file: "cohere-transcribe-2.0-nano-F16.gguf", bytes: 941902880, sha256: "05349ae07c7278173f733ee443a6f8e094e13ed2172c63ff4ec7e652696011aa" },
      { quant: "Q8_0", file: "cohere-transcribe-2.0-nano-Q8_0.gguf", bytes: 527797280, sha256: "2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89" },
      { quant: "Q6_K", file: "cohere-transcribe-2.0-nano-Q6_K.gguf", bytes: 420820000, sha256: "367ab6e7dabc0e9c439281fa65565fc47a81080bb8c7cbaafd754d6e8fd2ffaf" },
      { quant: "Q5_K_M", file: "cohere-transcribe-2.0-nano-Q5_K_M.gguf", bytes: 385788960, sha256: "b4777c482d026ef4f9b9df26692e41abf0a214cf4324ebbee86756e97c16286f" },
      { quant: "Q4_K_M", file: "cohere-transcribe-2.0-nano-Q4_K_M.gguf", bytes: 334728224, sha256: "96685bb54510d43e6cd7c72902931a232466721cc4de3cec5d5d4f3438bcf81" },
    ],
  },
  {
    id: "parakeet-ultra",
    displayName: "Parakeet Ultra (0.6B)",
    architecture: "parakeet",
    ggufName: "Parakeet Ultra",
    repo: "handy-computer/parakeet-ultra-gguf",
    defaultQuant: "Q8_0",
    artifacts: [
      { quant: "F32", file: "parakeet-ultra-F32.gguf", bytes: 2509290240, sha256: "ae1df0bc1abd85407718b9be718634aad81cbba44ae18da078cc0dfa2d6eb5de" },
      { quant: "F16", file: "parakeet-ultra-F16.gguf", bytes: 1256724448, sha256: "cd97f94fa50a034a9019a47e2ed7a2de3963eed8316d1df4de9efdccca6fe78d" },
      { quant: "Q8_0", file: "parakeet-ultra-Q8_0.gguf", bytes: 740363168, sha256: "007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59" },
      { quant: "Q6_K", file: "parakeet-ultra-Q6_K.gguf", bytes: 611196832, sha256: "ba146253d9b5eb7c729dfa897174cb5bad0a7d05129863805e0caf7d571c7493" },
      { quant: "Q5_K_M", file: "parakeet-ultra-Q5_K_M.gguf", bytes: 549800864, sha256: "f6e3d8172547a3bb468e92ff395696e6d2e0371a9e52690a27741b4e8561c997" },
      { quant: "Q4_K_M", file: "parakeet-ultra-Q4_K_M.gguf", bytes: 486280096, sha256: "c69b7a5f9071a7afd8a1818ef7ae542c386c4b01ed0cac380c19a99947646bf9" },
    ],
  },
];

export const CATALOG_MODEL_IDS = CATALOG_MODELS.map((model) => model.id);

export function catalogModel(id: string): CatalogModel | undefined {
  return CATALOG_MODELS.find((model) => model.id === id);
}

export function downloadUrl(model: CatalogModel, artifact: ModelArtifact): string {
  return `${HF_BASE}/${model.repo}/resolve/main/${artifact.file}`;
}

/** A model file matched to the catalogue */
export interface IdentifiedGguf {
  model: CatalogModel;
  /** Quantization name; one media-transcriber does not list when the size is not an official one */
  quant: string;
  /** The official build this file has the size of; absent for any other size */
  artifact?: ModelArtifact;
}

/**
 * Match a GGUF header to a catalogue model. The quantization comes from the
 * official artifact with exactly this size, and otherwise from the header's
 * type tag.
 */
export function identifyGguf(header: GgufHeader, bytes: number): IdentifiedGguf | null {
  const model = CATALOG_MODELS.find(
    (candidate) => candidate.architecture === header.architecture && candidate.ggufName === header.name,
  );
  if (!model) return null;

  // BF16 and F16 builds of one model have the same size: the type tag breaks the tie.
  const sized = model.artifacts.filter((artifact) => artifact.bytes === bytes);
  const artifact = sized.find((candidate) => candidate.quant === GGUF_FILE_TYPES[header.fileType]) ?? sized[0];
  return {
    model,
    quant: artifact?.quant ?? GGUF_FILE_TYPES[header.fileType] ?? `type-${header.fileType}`,
    ...(artifact ? { artifact } : {}),
  };
}
