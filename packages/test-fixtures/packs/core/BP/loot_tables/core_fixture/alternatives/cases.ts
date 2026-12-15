import { defineMany } from '@bedrock-core/builder-generator/templates';
import { comparisonTables } from '../../../../../../src/loot-alternatives.ts';

export default defineMany(entry => entry.name, entry => entry.document, comparisonTables());
