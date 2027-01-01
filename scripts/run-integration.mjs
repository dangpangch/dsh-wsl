/** Run the Electron-host real-WSL integration test using DSH's own runtime. */

import { spawn } from 'node:child_process'

const executable = process.env.DSH_NODE_EXECUTABLE
if (executable === undefined || executable === '' || process.env.DSH_INSTALL_DIR === undefined) {
  console.error('Run this script from a DSH environment where DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR are set.')
  process.exitCode = 2
} else {
  const child = spawn(executable, ['--test', '--test-concurrency=1', 'test/integration/real-wsl.test.js'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_WSL_INTEGRATION: '1' },
    shell: false,
    stdio: 'inherit',
    windowsHide: true,
  })
  child.once('error', error => {
    console.error(`Cannot start DSH's Electron runtime: ${error.message}`)
    process.exitCode = 1
  })
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal === null ? 1 : 1)
  })
}

