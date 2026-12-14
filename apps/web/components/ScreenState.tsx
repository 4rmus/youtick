import type { ReactNode } from 'react';

import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';

interface ScreenStateProps {
    icon?: ReactNode;
    title: string;
    description?: string;
    actions?: ReactNode;
    children?: ReactNode;
    className?: string;
    tone?: 'default' | 'danger' | 'success';
}

export function ScreenState({
    icon,
    title,
    description,
    actions,
    children,
    className,
    tone = 'default',
}: ScreenStateProps) {
    return (
        <Card className={cn('mx-auto w-full max-w-xl p-7 text-center sm:p-8', className)}>
            {icon && (
                <div
                    className={cn(
                        'mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-full border bg-spotlight/10',
                        tone === 'danger' && 'border-destructive/30 bg-destructive/10 text-destructive',
                        tone === 'success' && 'border-emerald-300/30 bg-emerald-300/10 text-emerald-300',
                        tone === 'default' && 'border-spotlight/25 text-spotlight',
                    )}
                >
                    {icon}
                </div>
            )}
            <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">{title}</h1>
            {description && (
                <p className="mx-auto mt-3 max-w-md text-base leading-relaxed text-zinc-300">
                    {description}
                </p>
            )}
            {children && <div className="mt-5">{children}</div>}
            {actions && (
                <div className="mt-6 flex flex-col justify-center gap-3 sm:flex-row">
                    {actions}
                </div>
            )}
        </Card>
    );
}
