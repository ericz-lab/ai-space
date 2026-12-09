/**
 * Whether a mutant still compiles: a language service over the repository's tsconfig, asked for
 * the diagnostics of the one mutated file. A change that breaks another file's types is not seen
 * (the check stays per file, which keeps it at a fraction of a second).
 */
import ts from "typescript";
import { join } from "node:path";

/** Diagnostics a mutant may cause without being meaningless: unused names and unreachable code. */
const IGNORED = new Set([6133, 6138, 6192, 6196, 6198, 6199, 6205, 7027, 7028]);

export class MutantChecker {
  readonly service: ts.LanguageService;
  private readonly versions = new Map<string, number>();
  private readonly overrides = new Map<string, string>();
  private readonly baseline = new Map<string, Set<string>>();

  constructor(readonly root: string) {
    const configPath = join(root, "tsconfig.json");
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root);
    const files = parsed.fileNames;
    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => files,
      getScriptVersion: f => String(this.versions.get(f) ?? 0),
      getScriptSnapshot: f => {
        const text = this.overrides.get(f) ?? ts.sys.readFile(f);
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
      },
      getCurrentDirectory: () => root,
      getCompilationSettings: () => parsed.options,
      getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
      fileExists: ts.sys.fileExists,
      readFile: f => this.overrides.get(f) ?? ts.sys.readFile(f),
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
    };
    this.service = ts.createLanguageService(host, ts.createDocumentRegistry());
  }

  /** The program's view of a file, for its checker. */
  program(): ts.Program {
    return this.service.getProgram()!;
  }

  private errors(file: string): Set<string> {
    const diags = [...this.service.getSyntacticDiagnostics(file), ...this.service.getSemanticDiagnostics(file)];
    return new Set(diags.filter(d => !IGNORED.has(d.code)).map(d => `${d.code}:${ts.flattenDiagnosticMessageText(d.messageText, " ")}`));
  }

  /** True when the file with this text has no error the original file did not have. */
  compiles(file: string, text: string): boolean {
    if (!this.baseline.has(file)) this.baseline.set(file, this.errors(file));
    const before = this.baseline.get(file)!;
    this.overrides.set(file, text);
    this.versions.set(file, (this.versions.get(file) ?? 0) + 1);
    try {
      for (const e of this.errors(file)) if (!before.has(e)) return false;
      return true;
    } finally {
      this.overrides.delete(file);
      this.versions.set(file, (this.versions.get(file) ?? 0) + 1);
    }
  }
}
