import { CONFIG_ERRORS, MIDEN_NETWORK } from '@/config/psm';
import { networkBadge } from '@/lib/networkBadge';

/** The network this deployment is on, always visible in the header. */
export function NetworkBadge() {
  const { label, realFunds, title } = networkBadge(MIDEN_NETWORK, CONFIG_ERRORS.length > 0);
  return (
    <span
      data-testid="network-badge"
      title={title}
      aria-label={title}
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-sm text-[11px] font-[600] uppercase tracking-wide whitespace-nowrap ${
        realFunds ? 'bg-[#0F7B3F] text-white' : 'bg-[#FFF3C4] text-[#7A5200] border border-[#E0B400]'
      }`}
    >
      <span aria-hidden className={`w-1.5 h-1.5 rounded-full ${realFunds ? 'bg-white' : 'bg-[#B37A00]'}`} />
      {label}
    </span>
  );
}
