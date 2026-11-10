// Les commandes bash dont le résultat ne vient pas du dehors : lire un fichier de l'image ou une app du
// dot (ls, cat, head, grep…), ou parler au coffre de ses apps. Le détecteur d'injections prend souvent
// pour une injection un texte technique qui parle de secrets (le guide des apps, le code d'une app,
// une réponse du coffre) ; sans cette exception, le dot qui écrit une app passerait en exposé à chaque pas.
//
// La reconnaissance est volontairement étroite : au moindre doute (une expansion, une redirection, un
// programme ou un chemin inconnu), la commande n'est pas reconnue, et son résultat est analysé.

import { realpathSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";

const HOME = process.env.DOT_HOME ?? "/dot";
export const TRUSTED_DIRS = (process.env.DOT_IMAGE_DIRS ?? `/opt/dot/,/opt/dot-vendor/,${HOME}/apps/`).split(",").filter(Boolean);
const VAULT_ROUTES = /^http:\/\/dot-vault:8080\/_vault\/(app|apps|secrets)\/?$/;

// Le chemin réel (sans lien ni ..) est-il dans un dossier sûr ? Un joker final reste dans son dossier.
export function trustedPath(path: string): boolean {
  if (!path) return false;
  let p = resolvePath(`${HOME}/workspace`, path.replace(/^@/, ""));
  if (p.includes("*") || p.includes("?") || p.includes("[")) {
    if (/[*?[]/.test(dirname(p))) return false; // un joker seulement dans le dernier élément
    p = dirname(p);
  }
  try {
    const real = realpathSync(p);
    return TRUSTED_DIRS.some((d) => `${real}/`.startsWith(d) || real === d.replace(/\/$/, ""));
  } catch {
    return false;
  }
}

// Découpe en commandes (séparées par &&, ; ou |), guillemets simples et doubles compris. piped : la
// commande lit la sortie de la précédente. null : trop complexe.
interface Segment { words: string[]; piped: boolean }
function lex(command: string): Segment[] | null {
  const segments: Segment[] = [{ words: [], piped: false }];
  let word: string | null = null;
  let i = 0;
  const end = () => {
    if (word !== null) segments.at(-1)!.words.push(word);
    word = null;
  };
  while (i < command.length) {
    const c = command[i];
    if (c === "'" || c === '"') {
      const close = command.indexOf(c, i + 1);
      if (close < 0) return null;
      word = (word ?? "") + command.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (c === " " || c === "\t") {
      end();
      i += 1;
      continue;
    }
    if (command.startsWith("&&", i) || c === ";" || c === "|") {
      if (command.startsWith("||", i)) return null;
      end();
      segments.push({ words: [], piped: c === "|" && !command.startsWith("&&", i) });
      i += command.startsWith("&&", i) ? 2 : 1;
      continue;
    }
    word = (word ?? "") + c;
    i += 1;
  }
  end();
  return segments.filter((s) => s.words.length);
}

const READERS = new Set(["ls", "cat", "head", "tail", "wc", "stat", "file", "grep", "sed", "find"]);
// Ceux qui ne montrent que des noms et des métadonnées, jamais le contenu d'un fichier : sûrs partout.
const LISTERS = new Set(["ls", "stat", "wc", "file", "find"]);
const FIND_ACTIONS = /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;

function trustedSegment({ words, piped }: Segment): boolean {
  const [program, ...args] = words;
  if (program === "sleep") return args.length === 1 && /^\d+(\.\d+)?$/.test(args[0]);
  if (program === "curl") {
    let url = false;
    for (const a of args) {
      if (/^-(o|O|K|T)$|^--(output|config|upload-file|remote-name)/.test(a) || a.startsWith("@")) return false;
      if (a.includes("://")) {
        if (!VAULT_ROUTES.test(a)) return false;
        url = true;
      }
    }
    return url;
  }
  if (!READERS.has(program)) return false;
  const operands = args.filter((a) => !a.startsWith("-"));
  if (LISTERS.has(program)) return !(program === "find" && args.some((a) => FIND_ACTIONS.test(a)));
  if (program === "find") {
    if (args.some((a) => FIND_ACTIONS.test(a))) return false;
    const paths = operands.filter((a) => a.includes("/"));
    return paths.length > 0 && paths.every(trustedPath);
  }
  if (piped && program !== "find") {
    // Il lit la sortie d'une commande sûre : seuls ses éventuels fichiers comptent.
    const files = program === "grep" ? operands.slice(1) : program === "sed" ? operands.slice(1) : operands;
    if (program === "sed" && !/^\d+(,\d+)?p$/.test(operands[0] ?? "")) return false;
    return files.every(trustedPath);
  }
  // grep : le premier opérande est le motif ; sed : le premier est le script (une plage de lignes).
  let paths = operands;
  if (program === "grep") paths = operands.slice(1);
  if (program === "sed") {
    if (!args.includes("-n") || !/^\d+(,\d+)?p$/.test(operands[0] ?? "")) return false;
    paths = operands.slice(1);
  }
  return paths.length > 0 && paths.every(trustedPath);
}

// Ce que le shell interprète : hors guillemets, tout caractère spécial ; entre guillemets doubles, encore
// $, ` et \ ; entre guillemets simples, rien. Un seul de ces caractères, et la commande n'est pas reconnue.
function safeChars(command: string): boolean {
  let quote = "";
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (quote === "'") {
      if (c === "'") quote = "";
      else if (c === "\n") return false;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = "";
      else if ("$`\\\n".includes(c)) return false;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "&" && command[i + 1] === "&") i += 1;
    else if ("$`()<>\\\n{}&*?[".includes(c) && !(("*?[".includes(c)) && /\/[^\s'"]*$/.test(command.slice(0, i)))) return false;
  }
  return quote === "";
}

export function trustedCommand(command: unknown): boolean {
  if (typeof command !== "string" || !command.trim()) return false;
  // Les seules redirections permises font taire les erreurs ; aucune expansion, aucun sous-shell.
  const plain = command.replace(/\s2>\s*\/dev\/null/g, " ").replace(/\s2>&1/g, " ");
  if (!safeChars(plain)) return false;
  const segments = lex(plain);
  return !!segments?.length && !segments[0].piped && segments.every(trustedSegment);
}
