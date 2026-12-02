// The slash commands of the interactive mode: their names, what they take,
// what /help says, and what Tab offers for their arguments. The App runs
// them (app.js, cmd<Name>).
//
// busy: may run while an answer or a download is going.

export const COMMANDS = [
  { name: 'help', group: 'Screen', help: 'These commands', busy: true },
  { name: 'model', group: 'Chat', args: '[name|auto]', help: 'The model to chat with, or the ones you can pick', busy: true, complete: 'models' },
  { name: 'think', group: 'Chat', args: 'on|off', help: 'Let models that reason think before they answer', busy: true, complete: 'onoff' },
  { name: 'web', group: 'Chat', args: 'on|off', help: 'Search the web (DuckDuckGo) when the model says it helps', busy: true, complete: 'onoff' },
  { name: 'attach', group: 'Chat', args: '<file>', help: 'Attach a file to your next message (or drop it on the window)', busy: true, complete: 'path' },
  { name: 'recall', group: 'Chat', args: '[words]', help: 'Ask what your other devices remember, for your next message', busy: true },
  { name: 'mesh-memory', group: 'Chat', args: 'on|off|clear', help: 'Read what your devices remember, and keep chats for them', busy: true, complete: 'meshMemory' },
  { name: 'new', group: 'Chat', help: 'Start a new conversation' },
  { name: 'models', group: 'Models', args: '[all]', help: 'Models that suit this device, and how each fits', busy: true },
  { name: 'search', group: 'Models', args: '<words>', help: 'Search Hugging Face for GGUF models', busy: true },
  { name: 'files', group: 'Models', args: '<repo|#>', help: 'A repository\'s quantizations, their sizes and fit', busy: true, complete: 'repos' },
  { name: 'pull', group: 'Models', args: '<repo> <type> | <#>', help: 'Download a model, checked against its SHA-256', complete: 'pull' },
  { name: 'rm', group: 'Models', args: '<model>', help: 'Remove a model from this device', complete: 'local' },
  { name: 'import', group: 'Models', args: '<file.gguf>', help: 'Use a GGUF file already on this device', complete: 'path' },
  { name: 'mesh', group: 'Meshes', help: 'The meshes this device is in, and the ones it left', busy: true },
  { name: 'devices', group: 'Meshes', help: 'The devices you reach: memory, models, round trip', busy: true },
  { name: 'create', group: 'Meshes', args: '[name]', help: 'Create a private mesh and show its code' },
  { name: 'join', group: 'Meshes', args: '<code> [name]', help: 'Join a mesh with a code from another device' },
  { name: 'invite', group: 'Meshes', args: '[mesh]', help: 'Show a mesh\'s code again', busy: true, complete: 'meshes' },
  { name: 'rename', group: 'Meshes', args: '<mesh> <name>', help: 'What this device calls a mesh', busy: true, complete: 'allMeshes' },
  { name: 'leave', group: 'Meshes', args: '<mesh>', help: 'Leave a mesh (its code stays, for /rejoin)', complete: 'meshes' },
  { name: 'rejoin', group: 'Meshes', args: '<mesh>', help: 'Join a mesh you left, without its code', complete: 'leftMeshes' },
  { name: 'forget', group: 'Meshes', args: '<mesh>', help: 'Drop a left mesh and its code from this device', complete: 'leftMeshes' },
  { name: 'lend', group: 'Sharing', args: 'on|off', help: 'Run your other devices\' requests here', busy: true, complete: 'onoff' },
  { name: 'memory', group: 'Sharing', args: '<GB|auto>', help: 'The most memory to lend', busy: true, complete: 'memory' },
  { name: 'public', group: 'Sharing', args: 'on|off', help: 'Join the public mesh and see its devices', busy: true, complete: 'onoff' },
  { name: 'use-public', group: 'Sharing', args: 'on|off', help: 'Send prompts to strangers\' devices when yours cannot run them', busy: true, complete: 'onoff' },
  { name: 'serve-public', group: 'Sharing', args: 'on|off', help: 'Run strangers\' prompts on this device', busy: true, complete: 'onoff' },
  { name: 'mode', group: 'Options', args: 'auto|delegate|pipeline', help: 'One device per answer, split across devices, or either', busy: true, complete: 'mode' },
  { name: 'ctx', group: 'Options', args: '<tokens>', help: 'Context length, from the next start', busy: true },
  { name: 'guesses', group: 'Options', args: 'on|off', help: 'Guess words ahead and check them in one pass: faster answers that read the same', busy: true, complete: 'onoff' },
  { name: 'settings', group: 'Options', help: 'Every option in one view', busy: true },
  { name: 'theme', group: 'Screen', args: '[name]', help: 'The colors of one of PeerSky\'s browser themes', busy: true, complete: 'themes' },
  { name: 'log', group: 'Screen', args: '[n]', help: 'What the mesh noted in passing, such as devices it could not reach', busy: true },
  { name: 'clear', group: 'Screen', help: 'Clear the screen (the conversation goes on)', busy: true },
  { name: 'exit', group: 'Screen', help: 'Quit', busy: true },
  { name: 'quit', group: 'Screen', help: 'Quit', busy: true, hidden: true }
]

export function findCommand (name) {
  return COMMANDS.find((c) => c.name === name) || null
}

// The commands that start with what was typed after the slash.
export function matchCommands (prefix) {
  const p = prefix.toLowerCase()
  return COMMANDS.filter((c) => !c.hidden && c.name.startsWith(p))
}
