import { applyPatchTool } from './apply-patch.ts';
import { browserUseTool } from './browser-use.ts';
import { getDefaultCwdTool, setDefaultCwdTool } from './default-cwd.ts';
import { execCommandTool, killSessionTool, readOutputTool, writeStdinTool } from './exec.ts';
import { gitDiffTool, gitLogTool, gitStatusTool } from './git.ts';
import { humanHelpTool } from './human-help.ts';
import { listDirTool } from './list-dir.ts';
import { listFilesTool } from './list-files.ts';
import { checkExecEnvironmentTool, requestPermissionsTool } from './permissions.ts';
import { readFileTool } from './read-file.ts';
import { searchTextTool } from './search-text.ts';
import { serverInfoTool } from './server-info.ts';
import type { Tool } from './tool.ts';
import { viewImageTool } from './view-image.ts';

/** The tools every installation has. The order here is the order clients list them in. */
export const CORE_TOOLS: readonly Tool[] = [
  serverInfoTool,
  checkExecEnvironmentTool,
  getDefaultCwdTool,
  setDefaultCwdTool,
  readFileTool,
  listDirTool,
  listFilesTool,
  searchTextTool,
  applyPatchTool,
  execCommandTool,
  writeStdinTool,
  killSessionTool,
  readOutputTool,
  gitStatusTool,
  gitDiffTool,
  gitLogTool,
  requestPermissionsTool,
  browserUseTool,
  viewImageTool,
  humanHelpTool,
];
