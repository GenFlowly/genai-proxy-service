import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const ROOT = path.join(__dirname, '../..');

/** The app's own sources as JavaScript in `dir`, for a test that runs them in a real Electron: `dir/src/...`, with this checkout's packages beside. */
export function compileSources(dir: string): void {
  const { config } = ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile) as { config: { compilerOptions: object } };
  const { options } = ts.convertCompilerOptionsFromJson({ ...config.compilerOptions, module: 'commonjs', noEmit: false, sourceMap: false }, ROOT);
  const compile = (from: string, to: string) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      if (entry.isDirectory()) compile(source, path.join(to, entry.name));
      else if (entry.name.endsWith('.json')) fs.copyFileSync(source, path.join(to, entry.name));
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
        fs.writeFileSync(path.join(to, entry.name.replace(/\.ts$/, '.js')), ts.transpileModule(fs.readFileSync(source, 'utf8'), { compilerOptions: options }).outputText);
      }
    }
  };
  compile(path.join(ROOT, 'src'), path.join(dir, 'src'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
}
