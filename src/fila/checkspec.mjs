// Shape of the declared checks. Pure module: plan, validation and queue import it.
import path from 'node:path';
import { createHash } from 'node:crypto';

export const RUNNERS = ['pytest', 'vitest', 'node', 'bun'];
export const SERVICES = ['postgres'];
export const TEST_FILE = /\.(?:py|[cm]?[jt]sx?)(?:::[a-zA-Z_0-9]+)*$/;
export const relative = name => typeof name === 'string' && name.length && name.length < 300 &&
  /^[a-zA-Z0-9_./@:+-]+$/.test(name) && !name.startsWith('-') && !path.isAbsolute(name) &&
  !name.split('/').includes('..');

const KEYS = ['name', 'runner', 'cwd', 'files', 'pythonPath', 'services', 'env', 'dependencies', 'setup', 'changed', 'exclude'];
// Preparation before pytest, such as a migration: one Python module and plain arguments, never a shell.
const MODULE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const ARGUMENT = /^[\w./:=@+,-]{1,200}$/;
const reserved = key => ['PATH', 'HOME'].includes(key) || key.startsWith('LD_');

export function checkSpec(check) {
  const label = typeof check?.name === 'string' ? ' ' + check.name.slice(0, 80) : '';
  const fail = () => { throw new Error('Confira a verificação declarada' + label + '.'); };
  if (!check || typeof check !== 'object' || Array.isArray(check) || Object.keys(check).some(k => !KEYS.includes(k))) fail();
  const { name, runner, cwd = '.', files: given, pythonPath = [], services = [], env = {}, dependencies, setup, changed, exclude } = check;
  // changed: the Rodízio also runs the tests the step created or changed under cwd, so fixed files become optional.
  // exclude: changed tests left out, such as a test that fails the same way on the lot base.
  if (changed !== undefined && changed !== true) fail();
  if (exclude !== undefined && (!changed || !Array.isArray(exclude) || !exclude.length || exclude.length > 12 ||
      !exclude.every(f => relative(f) && TEST_FILE.test(f))))
    fail();
  const files = changed && given === undefined ? [] : given;
  if (setup !== undefined && (runner !== 'pytest' || !Array.isArray(setup) || !setup.length || setup.length > 8 ||
      !MODULE.test(setup[0]) || !setup.slice(1).every(a => typeof a === 'string' && ARGUMENT.test(a))))
    fail();
  if (typeof name !== 'string' || !/^[\p{L}\p{N} ._-]{1,80}$/u.test(name) || !RUNNERS.includes(runner) || !relative(cwd) ||
      !Array.isArray(files) || (!files.length && !changed) || files.length > 12 || !files.every(f => relative(f) && TEST_FILE.test(f)) ||
      !Array.isArray(pythonPath) || pythonPath.length > 8 || !pythonPath.every(relative) ||
      !Array.isArray(services) || !services.every(s => SERVICES.includes(s)) ||
      !env || typeof env !== 'object' || Array.isArray(env) || Object.keys(env).length > 12 ||
      !Object.entries(env).every(([k, v]) => /^[A-Z][A-Z0-9_]{0,63}$/.test(k) && !reserved(k) &&
        typeof v === 'string' && v.length <= 400 && !/[\0\n\r]/.test(v)) ||
      (dependencies !== undefined && (typeof dependencies !== 'string' || !path.isAbsolute(dependencies) ||
        dependencies.length > 400 || dependencies.split('/').includes('..'))))
    fail();
  return { name, runner, cwd, files: [...files], pythonPath: [...pythonPath], services: [...new Set(services)],
    env: { ...env }, ...(dependencies && { dependencies }), ...(setup && { setup: [...setup] }), ...(changed && { changed }), ...(exclude && { exclude: [...exclude] }) };
}

export function declaredChecks(list) {
  if (!Array.isArray(list) || !list.length || list.length > 12) throw new Error('Confira a verificação declarada. Use de 1 a 12.');
  const checks = list.map(checkSpec);
  if (new Set(checks.map(c => c.name)).size !== checks.length) throw new Error('Confira a verificação declarada. Os nomes se repetem.');
  return checks;
}

export function manualItems(list) {
  if (!Array.isArray(list) || list.length > 10 ||
      !list.every(item => typeof item === 'string' && item.trim() && item.length <= 300))
    throw new Error('Informe até 10 itens manuais, com até 300 caracteres cada.');
  return list.map(item => item.trim());
}

// Timings and addresses change between identical runs. They are not progress.
const stable = text => String(text ?? '').replace(/\d+(?:\.\d+)?\s*(?:ms|s)\b/g, '').replace(/0x[0-9a-f]+/gi, '');
export const failureKey = failed => createHash('sha256')
  .update(JSON.stringify((failed ?? []).map(f => [f.name, f.code ?? null, stable(f.tail)]))).digest('hex');
