import os from 'os';
import path from 'path';

const configRoot = process.platform === 'linux'
  ? (path.isAbsolute(process.env.XDG_CONFIG_HOME || '') ? process.env.XDG_CONFIG_HOME : path.join(os.homedir(), '.config'))
  : (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'));

const appDataDir = path.join(configRoot, 'Antigravity');
export const APP_STORAGE_PATH = path.join(appDataDir, 'app_storage.json');
export const DEVTOOLS_PORT_PATH = path.join(appDataDir, 'DevToolsActivePort');
