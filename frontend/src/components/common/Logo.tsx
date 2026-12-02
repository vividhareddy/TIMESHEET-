import waverlyLogo from '@/assets/waverly-logo.png';
import { cn } from '@/utils/format';

/**
 * The official Waverly Technologies logo (company brand), shown as-is — never redrawn or recoloured.
 * It ships on a transparent background, so on a dark surface it sits inside a light backdrop for
 * contrast rather than being altered; on a light surface no backdrop is needed.
 */
export function WaverlyLogo({ className, imgClassName, onDark = true }: { className?: string; imgClassName?: string; onDark?: boolean }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center justify-center rounded-lg', onDark && 'bg-white px-2.5 py-1.5 shadow-pop', className)}>
      <img src={waverlyLogo} alt="Waverly Technologies" className={cn('h-full w-auto object-contain', imgClassName)} />
    </span>
  );
}
