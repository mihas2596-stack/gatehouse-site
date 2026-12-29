import { agreedExtraKeys, agreedExtras, type AgreedExtra } from "@/config/deepAreas";

export function AgreedExtras({ selected, onChange }: {
  selected: AgreedExtra[]; onChange: (key: AgreedExtra, checked: boolean) => void;
}) {
  return (
    <fieldset className="mt-1 min-w-0 border-t border-border">
      <legend className="pr-2 font-semibold">Extra rooms &amp; services</legend>
      <p className="my-2 text-sm text-muted-foreground" id="agreed-help">
        Only select work you arranged with Gatehouse. You’ll need your promo code on the next step.
      </p>
      <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
        {agreedExtraKeys.map(key => (
          <label key={key} htmlFor={`q-${key}`} className="flex min-h-12 cursor-pointer items-start gap-3 py-2 text-base">
            <input type="checkbox" id={`q-${key}`} aria-describedby={`agreed-help q-${key}-hint`}
              className="mt-0.5 size-5 shrink-0 rounded border-input accent-primary"
              checked={selected.includes(key)} onChange={event => onChange(key, event.target.checked)} />
            <span>
              <span className="font-medium">{agreedExtras[key].name}</span>
              <span id={`q-${key}-hint`} className="mt-0.5 block text-sm leading-snug text-muted-foreground">{agreedExtras[key].description}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
