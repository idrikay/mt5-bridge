'use strict';

const { z } = require('zod');

// ---------------------------------------------------------------------------
// Signal schema
// Validated against every incoming webhook request after source-specific
// parsing. Zod returns a structured error listing every failing field rather
// than short-circuiting on the first one.
// ---------------------------------------------------------------------------
const SignalSchema = z.object({
  strategyId:        z.string().min(1),
  signal:            z.enum(['LONG', 'SHORT', 'FLAT']),
  timestamp:         z.string().min(1),
  price:             z.number().optional(),
  isPyramid:         z.boolean().optional().default(false),
  units:             z.number().int().positive().optional().default(1),
  stopLossPercent:   z.number().positive().optional(),
  takeProfitPercent: z.number().positive().optional(),
  mode:              z.string().optional(),
  hmmState:          z.string().optional(),
  hmmBearProb:       z.number().min(0).max(1).optional(),
  hmmBullProb:       z.number().min(0).max(1).optional(),
});

module.exports = { SignalSchema };