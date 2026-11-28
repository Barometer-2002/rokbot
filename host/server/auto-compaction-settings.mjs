import { join } from 'node:path';
import {
  AUTO_COMPACTION_FILE,
  DEFAULT_AUTO_COMPACTION_CONFIG,
  parseAutoCompactionEnv,
  readAutoCompactionConfig,
  validateAutoCompactionConfig,
} from '../runtime/auto-compaction.mjs';
import { JsonStore } from './storage.mjs';

/** Persisted auto-compaction settings store with env-override visibility. */
export class AutoCompactionSettings {
  constructor(directory, { env = process.env } = {}) {
    this.env = env;
    this.store = new JsonStore(join(directory, AUTO_COMPACTION_FILE), {
      version: 1,
      settings: { ...DEFAULT_AUTO_COMPACTION_CONFIG },
    });
  }

  async load() {
    await this.store.load();
    return this;
  }

  current() {
    const stored = readAutoCompactionConfig(this.store.value.settings);
    const envOverrides = parseAutoCompactionEnv(this.env);
    return {
      ...stored,
      ...envOverrides,
      stored,
      envOverrides,
    };
  }

  async save(input) {
    const settings = validateAutoCompactionConfig(input);
    await this.store.mutate(state => {
      state.version = 1;
      state.settings = settings;
    });
    return this.current();
  }
}
