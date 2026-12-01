import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {PullError} from './pull-remote.js';

/** Secret payloads use anonymous pipes only, never argv, environment, temp files or diagnostics. */
export function vaultCall(action, target, value) {
  if (process.platform !== 'win32') return Promise.reject(new PullError('Pull credentials require Windows Credential Manager'));
  return new Promise((accept,reject) => {
    const child = spawn('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',fileURLToPath(new URL('./pull-vault.ps1',import.meta.url))],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    let output = ''; let tooLarge = false;
    const timer = setTimeout(()=>{child.kill();reject(new PullError('Windows credential operation timed out'));},15000);
    child.stdout.on('data', chunk=>{ if (output.length+chunk.length > 16384) {tooLarge=true;child.kill();} else output += chunk; });
    child.stderr.resume(); child.stdin.on('error',()=>{});
    child.on('error',()=>{clearTimeout(timer);reject(new PullError('Windows credential operation failed'));});
    child.on('close',code=>{
      clearTimeout(timer);
      if (code !== 0 || tooLarge) return reject(new PullError('Windows credential operation failed'));
      try { accept(JSON.parse(output)); } catch { reject(new PullError('Windows credential operation failed')); }
    });
    child.stdin.end(JSON.stringify({action,target,value}));
  });
}
export function setupVault(target) {
  if (process.platform !== 'win32') return Promise.reject(new PullError('Pull credentials require Windows Credential Manager'));
  return new Promise((accept,reject)=>{
    const child=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',fileURLToPath(new URL('./pull-vault.ps1',import.meta.url)),'-SetupTarget',target],{windowsHide:true,stdio:'inherit'});
    child.on('error',()=>reject(new PullError('Windows credential setup failed')));
    child.on('close',code=>code===0?accept():reject(new PullError('Windows credential setup failed')));
  });
}
export const windowsVault = {read:target=>vaultCall('read',target),write:(target,value)=>vaultCall('write',target,value),setup:setupVault,remove:target=>vaultCall('remove',target)};
