import { join } from 'node:path';
import { CerebralError } from '@cerebral/sdk';
import { connect, type Net } from './account.ts';
import { Store } from './store.ts';

/** The reasons of a sender whose record is damaged or lost. */
const LOST = ['store_unreadable', 'store_lost', 'history_not_read'];

/** A command: how it is called, and what it does with its arguments and the records. */
export type Command = [usage: string, run: (net: Net, store: Store, ...args: string[]) => Promise<void>];

/**
 * Run the command that the command line names, with the records in `file` of the
 * app's data folder. A command whose arguments do not fit prints how to call it.
 */
export async function runCommand(folder: string, commands: Record<string, Command>, fileOf: (args: string[]) => string): Promise<void> {
  const [name = '', ...args] = process.argv.slice(2);
  const [usage, run] = (Object.hasOwn(commands, name) && commands[name]) || [];
  if (usage === undefined || run === undefined || args.length !== (usage.match(/</g) ?? []).length || args.includes('')) {
    const lines = usage === undefined ? Object.entries(commands).map(([one, [its]]) => `${one} ${its}`) : [`${name} ${usage}`];
    console.error(`usage: node ${process.argv[1]?.split('/').at(-1)} ${lines.join('\n       or ')}`);
    process.exitCode = 2;
    return;
  }
  let store: Store | undefined;
  try {
    store = new Store(join(process.env['EXAMPLE_DATA'] ?? join(folder, 'data'), fileOf(args)));
    await run(await connect(store), store, ...args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    const reason = CerebralError.is(error) ? error.details?.reason : undefined;
    if (LOST.includes(String(reason))) console.error('What this account sent is no longer known for sure. Send nothing more, by no program, and follow "When the store is lost" in the README of the SDK.');
    process.exitCode = 1;
  } finally {
    store?.close();
  }
}

/** A whole number from 1 of the command line. */
export function whole(text: string, what: string): number {
  if (!/^[1-9]\d{0,14}$/.test(text)) throw new Error(`${what} must be a whole number from 1.`);
  return Number(text);
}

/** A person's name on the command line, which also names a file. */
export function nameOf(text: string | undefined): string {
  if (text === undefined || !/^[a-z][a-z0-9-]{0,30}$/.test(text)) throw new Error('A name has small letters, digits and hyphens.');
  return text;
}
