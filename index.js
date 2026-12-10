// @p2plabs/peer-llm: pool your devices into one AI computer.
//
// This is the runtime-neutral core: it runs wherever Hyperswarm runs, Node or
// Bare. The llama.cpp engine, the model store and the local HTTP API are in
// '@p2plabs/peer-llm/node'.

export { Mesh, DEFAULT_SHARE, DEFAULT_PUBLIC } from './lib/mesh.js'
export { DEFAULT_MESH_MEMORY, MESH_MEMORY_LIMITS, cleanMemoryQuery, cleanMemoryItem, cleanMemoryItems } from './lib/mesh-memory.js'
export { MeshError, DEFAULTS as DEFAULT_LIMITS } from './lib/router.js'
export { MemoryStorage } from './lib/storage.js'
export { Reputation, MARKS, MAX_MARKS } from './lib/trust.js'
export { schedule, DEFAULT_WEIGHTS, DEFAULT_CONSTRAINTS, PREFER } from './lib/scheduler.js'
export { assignLayers, memoryNeed, placeExperts, hasExperts, projectorNeed, PICTURE_TOKENS, DEFAULTS as DEFAULT_LAYERS } from './lib/layers.js'
export { modelPlan, readGGUF, parseGGUF } from './lib/gguf.js'
export { modelAlias } from './lib/capabilities.js'
export { modelName, modelNames, nameOfModelFile } from './lib/model-name.js'
export { withoutCitations } from './lib/citations.js'
export { assessRequest } from './lib/complexity.js'
export { splitThinking, withoutThinking, opensThinking, ThinkingStream, deltaPieces, THINK_TAGS } from './lib/think.js'
export { modelTier, AUTO } from './lib/routing.js'
export { encodeInvite, decodeInvite } from './lib/secret.js'
export { TYPES, PROTOCOL } from './lib/protocol.js'
export { cleanImageBody, checkPng, pngSize, MAX_IMAGE_BYTES } from './lib/image.js'
export { runAgent, agentChat, checkTools, wrapResult, AgentError, AGENT_LIMITS, DENIED, ANSWER_NOW, RESULT_NOTE, checkSchema, checkArguments, modelSchema, asData, agentTools, writePreview, TOOL_NAMES, TOOL_LIMITS, normalizeAgent, agentSystem, agentModel, stepText, ownNotesRule, madeNote, agentDraftRequest, parseAgentDraft, againChat, AGAIN_NOTE, memoryText, DEFAULT_AGENTS, AGENT_FIELDS, AGENT_ICONS, AGENT_STYLES, encodeAgentInvite, decodeAgentInvite, AGENT_INVITE_PREFIX, AGENT_INVITE_MAX } from './lib/agent.js'
