import type * as vscode from 'vscode';
import type { SpdxLicenseId } from '../types';
import { ConfigManager } from './configManager';
import type { ConfigurationWriter } from './configManager';
import { SETTINGS_SECTION } from './settings';

/**
 * File names checked, in order, when looking for the workspace license.
 * The list includes the mixed-case names used by most projects and the
 * lowercase variants allowed by case-sensitive file systems.
 */
export const LICENSE_FILE_CANDIDATES: readonly string[] = [
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
  'license',
  'license.md',
  'license.txt',
  'LICENCE',
  'LICENCE.md',
  'LICENCE.txt',
  'COPYING',
  'COPYING.md',
  'COPYING.txt'
];

/**
 * Minimal file system surface required to read the license file.
 */
export interface LicenseFileSystem {
  readFile(uri: unknown): PromiseLike<Uint8Array> | Uint8Array;
}

/**
 * Minimal workspace surface used by the detector.
 *
 * Only the first workspace folder is inspected, which mirrors the prototype:
 * a multi-root workspace has no single "project license" by default.
 */
export interface LicenseWorkspace {
  readonly workspaceFolders?: readonly { readonly uri: unknown }[] | undefined;
  readonly fs: LicenseFileSystem;
  /**
   * Joins a file name to a folder URI. The real extension uses
   * `vscode.Uri.joinPath`; tests can supply a simpler implementation.
   */
  readonly joinPath?: (root: unknown, name: string) => unknown;
}

/**
 * Prompt surface required to propose the detected license to the user.
 */
export interface LicenseProposalWindow {
  showInformationMessage(
    message: string,
    ...items: string[]
  ): Thenable<string | undefined> | string | undefined;
}

/**
 * Collaborators needed to propose, and optionally save, a license.
 */
export interface LicenseProposalDependencies {
  readonly window: LicenseProposalWindow;
  readonly configuration: ConfigurationWriter;
  readonly target: vscode.ConfigurationTarget;
}

/**
 * Result of inspecting the workspace and asking the user about the license.
 */
export interface WorkspaceLicenseProposal {
  readonly license: SpdxLicenseId;
  /** `true` only when the user accepted the proposal and the value was saved. */
  readonly applied: boolean;
}

/**
 * Button the user presses to accept the detected license.
 */
export const APPLY_DETECTED_LICENSE_ACTION = 'Use this license';

/**
 * Button the user presses to keep the current setting.
 */
export const DISMISS_DETECTED_LICENSE_ACTION = 'Not now';

const SPDX_ALIASES: Readonly<Record<string, SpdxLicenseId>> = {
  mit: 'MIT',
  'apache-2.0': 'Apache-2.0',
  'bsd-2-clause': 'BSD-2-Clause',
  'bsd-3-clause': 'BSD-3-Clause',
  isc: 'ISC',
  'mpl-2.0': 'MPL-2.0',
  'lgpl-2.1': 'LGPL-2.1',
  'lgpl-2.1-only': 'LGPL-2.1',
  'lgpl-3.0': 'LGPL-3.0',
  'lgpl-3.0-only': 'LGPL-3.0',
  'gpl-2.0': 'GPL-2.0',
  'gpl-2.0-only': 'GPL-2.0',
  'gpl-3.0': 'GPL-3.0',
  'gpl-3.0-only': 'GPL-3.0',
  'agpl-3.0': 'AGPL-3.0',
  'agpl-3.0-only': 'AGPL-3.0'
};

/** Only the title and first lines of a LICENSE file identify it: license texts mention other licenses further down. */
const HEAD_LINES = 15;

/**
 * GNU license families. Their titles never match at the same position ("GNU
 * General" vs "GNU Lesser General"), so the first title in the head wins.
 */
const GNU_LICENSES: ReadonlyArray<{ title: RegExp; versions: Readonly<Record<string, SpdxLicenseId>> }> = [
  { title: /gnu affero general public license/, versions: { '3': 'AGPL-3.0' } },
  { title: /gnu (?:lesser|library) general public license/, versions: { '2.1': 'LGPL-2.1', '3': 'LGPL-3.0' } },
  { title: /gnu general public license/, versions: { '2': 'GPL-2.0', '3': 'GPL-3.0' } }
];

/** The first non-empty lines, lower-case, with whitespace collapsed. */
const headOf = (text: string): string =>
  text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(0, HEAD_LINES)
    .join(' ')
    .toLowerCase()
    .replace(/\s+/g, ' ');

/**
 * Version of a GNU license named in the head: the "Version N" right after its
 * title, or the version of a license notice ("... as published by the Free
 * Software Foundation, either version N").
 */
const gnuVersion = (head: string, title: RegExp): string | undefined => {
  const titled = new RegExp(`${title.source},? version (\\d+(?:\\.\\d+)?)`).exec(head);
  if (titled) {
    return titled[1];
  }
  const notice = new RegExp(`${title.source} as published by the free software foundation[,;]? (?:either )?version (\\d+(?:\\.\\d+)?)`).exec(head);
  return notice?.[1];
};

/**
 * Identifies the SPDX license described by a LICENSE file from its title and
 * first lines only (the official texts mention other licenses further down).
 * For GNU licenses the first title found (Affero, Lesser/Library or plain GPL)
 * decides, together with the version that follows it. Returns `undefined` when the text is unknown,
 * so an unrecognised license is never guessed.
 */
export function detectLicenseFromText(text: string): SpdxLicenseId | undefined {
  if (!text || text.trim().length === 0) {
    return undefined;
  }

  const head = headOf(text);

  // Some repositories only keep an SPDX header in the file.
  const spdxHeader = head.match(/spdx-license-identifier:\s*([a-z0-9.+-]+)/);
  if (spdxHeader) {
    const identified = SPDX_ALIASES[spdxHeader[1]];
    if (identified) {
      return identified;
    }
  }

  // The license's own title comes first; a preamble may name another GNU license later
  // (GPL-2.0 mentions the Lesser GPL within its first lines).
  const titled = GNU_LICENSES.map((gnu) => ({ gnu, at: head.search(gnu.title) }))
    .filter((found) => found.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (titled) {
    const version = gnuVersion(head, titled.gnu.title);
    return version ? titled.gnu.versions[version] : undefined;
  }

  if (/mozilla public license,? version 2\.0/.test(head)) {
    return 'MPL-2.0';
  }

  if (head.includes('apache license') && head.includes('version 2.0')) {
    return 'Apache-2.0';
  }

  if (head.includes('mit license') || head.includes('permission is hereby granted, free of charge')) {
    return 'MIT';
  }

  if (head.includes('redistribution and use in source and binary forms')) {
    const isThreeClause = head.includes('neither the name') || head.includes('endorse or promote');
    return isThreeClause ? 'BSD-3-Clause' : 'BSD-2-Clause';
  }

  if (
    head.includes('isc license') ||
    head.includes('permission to use, copy, modify, and/or distribute this software')
  ) {
    return 'ISC';
  }

  return undefined;
}

function joinFileUri(workspace: LicenseWorkspace, root: unknown, name: string): unknown {
  if (workspace.joinPath) {
    return workspace.joinPath(root, name);
  }

  // Loaded lazily because the real `vscode` module is only available inside the extension host.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const vs = require('vscode') as typeof vscode;
  return vs.Uri.joinPath(root as vscode.Uri, name);
}

function readUtf8(data: Uint8Array): string {
  return Buffer.from(data).toString('utf8');
}

/**
 * Inspects the workspace root and returns the license found in its LICENSE
 * file, or `undefined` when the file is missing or not recognised.
 *
 * This function only reads: it never writes the setting. Use
 * {@link proposeWorkspaceLicense} to ask the user before applying a value.
 */
export async function detectWorkspaceLicense(
  workspace: LicenseWorkspace = getVsCodeWorkspace()
): Promise<SpdxLicenseId | undefined> {
  const folders = workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }

  const rootUri = folders[0].uri;

  for (const fileName of LICENSE_FILE_CANDIDATES) {
    try {
      const fileUri = joinFileUri(workspace, rootUri, fileName);
      const data = await workspace.fs.readFile(fileUri);
      const license = detectLicenseFromText(readUtf8(data));
      if (license) {
        return license;
      }
    } catch {
      // The file does not exist (or cannot be read): try the next candidate.
    }
  }

  return undefined;
}

/**
 * Asks the user whether the detected license should become the project
 * license. The setting is written only after the user accepts.
 */
export async function proposeLicense(
  license: SpdxLicenseId,
  dependencies: LicenseProposalDependencies
): Promise<boolean> {
  return (await askAndApply(license, dependencies)) === APPLY_DETECTED_LICENSE_ACTION;
}

/** Asks the user, saves the license if accepted, and returns the button chosen (undefined if closed). */
async function askAndApply(
  license: SpdxLicenseId,
  dependencies: LicenseProposalDependencies
): Promise<string | undefined> {
  const answer = await dependencies.window.showInformationMessage(
    `SchemAI detected "${license}" in the workspace LICENSE file. Use it as the project license?`,
    APPLY_DETECTED_LICENSE_ACTION,
    DISMISS_DETECTED_LICENSE_ACTION
  );

  if (answer === APPLY_DETECTED_LICENSE_ACTION) {
    await ConfigManager.saveProjectLicense(
      dependencies.configuration,
      license,
      dependencies.target
    );
  }
  return answer;
}

/**
 * Detects the workspace license and proposes it to the user.
 * Returns `undefined` when no license could be detected.
 */
export async function proposeWorkspaceLicense(
  workspace: LicenseWorkspace,
  dependencies: LicenseProposalDependencies
): Promise<WorkspaceLicenseProposal | undefined> {
  const license = await detectWorkspaceLicense(workspace);
  if (!license) {
    return undefined;
  }

  const applied = await proposeLicense(license, dependencies);
  return { license, applied };
}

/** workspaceState key: the license the user answered "Not now" to, so it is not proposed again. */
export const DISMISSED_LICENSE_PROPOSAL_KEY = 'schemaAI.dismissedLicenseProposal';

/** Where the answer is remembered for the workspace (vscode.Memento, e.g. context.workspaceState). */
export interface ProposalMemory {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

/**
 * Activation entry point: detects the workspace license and proposes it only
 * when it differs from the license already configured and the user has not
 * answered "Not now" to that same license in this workspace (`memory`), so
 * the user is not asked again on every start.
 */
export async function offerWorkspaceLicense(
  workspace: LicenseWorkspace,
  dependencies: LicenseProposalDependencies,
  currentLicense: string,
  memory?: ProposalMemory
): Promise<WorkspaceLicenseProposal | undefined> {
  const license = await detectWorkspaceLicense(workspace);
  if (!license) {
    return undefined;
  }
  if (license.toUpperCase() === currentLicense.trim().toUpperCase()) {
    return { license, applied: false };
  }
  // The user already said "Not now" to this very proposal in this workspace.
  if (memory?.get<string>(DISMISSED_LICENSE_PROPOSAL_KEY) === license) {
    return { license, applied: false };
  }

  const answer = await askAndApply(license, dependencies);
  if (answer === DISMISS_DETECTED_LICENSE_ACTION) {
    await memory?.update(DISMISSED_LICENSE_PROPOSAL_KEY, license);
  }
  return { license, applied: answer === APPLY_DETECTED_LICENSE_ACTION };
}

/**
 * Loads the real VS Code workspace. Kept lazy so unit tests can run without
 * the extension host.
 */
export function getVsCodeWorkspace(): LicenseWorkspace {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const vs = require('vscode') as typeof vscode;
  return vs.workspace as unknown as LicenseWorkspace;
}

/**
 * Builds the real VS Code collaborators used to propose a license.
 */
export function createVsCodeProposalDependencies(): LicenseProposalDependencies {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const vs = require('vscode') as typeof vscode;
  return {
    window: vs.window,
    configuration: vs.workspace.getConfiguration(SETTINGS_SECTION),
    target: vs.ConfigurationTarget.Workspace
  };
}

/**
 * Object-oriented entry point kept for compatibility with the prototype.
 */
export class WorkspaceLicenseDetector {
  public static detectLicense(text: string): SpdxLicenseId | undefined {
    return detectLicenseFromText(text);
  }

  public static async detectWorkspaceLicense(
    workspace: LicenseWorkspace = getVsCodeWorkspace()
  ): Promise<SpdxLicenseId | undefined> {
    return detectWorkspaceLicense(workspace);
  }

  public static async proposeLicense(
    license: SpdxLicenseId,
    dependencies: LicenseProposalDependencies
  ): Promise<boolean> {
    return proposeLicense(license, dependencies);
  }

  public static async proposeWorkspaceLicense(
    workspace: LicenseWorkspace,
    dependencies: LicenseProposalDependencies
  ): Promise<WorkspaceLicenseProposal | undefined> {
    return proposeWorkspaceLicense(workspace, dependencies);
  }
}
