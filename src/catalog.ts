import catalogJson from './generated/catalog.json' with { type: 'json' };
import type { Catalog } from './types.ts';

/** Every NinjaOne operation this server knows about. Generated; see scripts/generate-catalog.ts. */
export const catalog = catalogJson as unknown as Catalog;
