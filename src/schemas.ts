import z from "zod";

const advisorySchema = z.object({
  id: z.number(),
  module_name: z.string(),
  severity: z.string(),
  title: z.string(),
  url: z.string(),
  patched_versions: z.string().nullable(),
  findings: z.array(z.object({ version: z.string() })),
});
export type Advisory = z.infer<typeof advisorySchema>;

/** The output of `pnpm audit --json`. */
export const auditSchema = z.union([
  z.object({ error: z.object({ message: z.string() }) }),
  z.object({ advisories: z.record(z.string(), advisorySchema) }),
]);

/** A package in `pnpm why --json` output. Importers have `depField` and an empty version. */
const whyPackageSchema = z.object({
  name: z.string(),
  version: z.string(),
  depField: z.string().optional(),
  get dependents() {
    return z.array(whyPackageSchema).optional();
  },
});
export const whySchema = z.array(whyPackageSchema);
