import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { QueueRowView } from "@oneshot-gtm/shared-types";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "../../api/client.ts";
import { usePrivacy } from "../../lib/privacy.tsx";
import { readOnly } from "../../lib/readOnly.ts";
import { Button } from "../primitives/Button.tsx";

/**
 * The row's send is held because the person's title names another employer
 * than the company. Fixing the title or the company clears it; so does
 * confirming where they work, which applies to this title at this company only.
 */
export function TitleCompanyHold({
  hold,
  rowId,
}: {
  hold: NonNullable<QueueRowView["sendHold"]>;
  rowId?: number;
}) {
  const { masked } = usePrivacy();
  const qc = useQueryClient();
  const approve = useMutation({
    mutationFn: () => api.approveTitleCompany(rowId!, hold.key ?? ""),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["queue"] });
      toast.success("employer confirmed · the draft can be sent");
    },
    onError: (err) => {
      void qc.invalidateQueries({ queryKey: ["queue"] });
      toast.error(`couldn't confirm the employer · ${err.message}`);
    },
  });
  return (
    <details className="text-[12px] leading-5 text-[color:var(--ink-blocked-2)]">
      <summary className="cursor-pointer font-medium">Held · check employer</summary>
      <div role="note" className="mt-2">
        <p>{masked ? "Employer details hidden in privacy mode." : hold.reason}</p>
        <p>Regenerating the draft will not clear this hold.</p>
        {rowId != null && (
          <Button
            size="sm"
            variant="ghost"
            className="mt-1"
            disabled={approve.isPending}
            onClick={() => approve.mutate()}
            title="Covers this title at this company; a change to either is checked again"
            {...readOnly}
          >
            {approve.isPending && <Loader2 size={11} className="animate-spin" />}
            They work at this company
          </Button>
        )}
      </div>
    </details>
  );
}
