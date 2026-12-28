import { supabaseServiceClient as supabase } from "../../config/supabase.js";
import type { TenantContext } from "../../utils/tenant.js";
import type { SessionSummary } from "./session_summary.schema.js";

export const sessionSummaryRepository = {
    async upsertSummary(
        context: TenantContext,
        summary: Omit<SessionSummary, "computed_at" | "organization_id">,
    ): Promise<void> {
        const { error } = await supabase
            .from("session_summaries")
            .upsert(
                {
                    ...summary,
                    organization_id: context.organizationId,
                    computed_at: new Date().toISOString(),
                },
                { onConflict: "session_id" },
            );

        if (error) {
            throw new Error(`Failed to upsert session summary: ${error.message}`);
        }
    },
};
