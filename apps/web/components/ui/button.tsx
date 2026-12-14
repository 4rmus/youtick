import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"
import { focus } from "./styles"

const buttonVariants = cva(
  `inline-flex max-w-full items-center justify-center gap-2 rounded-full text-center font-semibold leading-tight text-balance transition-colors disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 ${focus}`,
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground hover:bg-zinc-200",
        destructive:
          "bg-destructive text-primary-foreground hover:bg-red-200",
        outline:
          "border border-input bg-transparent text-foreground hover:border-spotlight hover:bg-accent",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        ghost: "hover:bg-accent hover:text-accent-foreground",
        link: "text-primary underline-offset-4 hover:underline",
        near: "bg-near-green text-near-black hover:bg-near-green/80 shadow-lg shadow-near-green/20 font-semibold",
      },
      size: {
        default: "min-h-12 px-5 py-2.5 text-sm",
        sm: "min-h-11 px-4 py-2 text-sm",
        lg: "min-h-13 px-7 py-3 text-base",
        icon: "size-11 shrink-0 text-sm",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
  VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button"
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    )
  }
)
Button.displayName = "Button"

export { Button, buttonVariants }
