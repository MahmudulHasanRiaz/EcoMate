import { useState } from 'react'
import { z } from 'zod'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { Link, useNavigate } from '@tanstack/react-router'
import { ArrowRight } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { toast } from 'sonner'
import { authClient } from '@/lib/better-auth-client'
import { baErrorMessage } from '@/lib/ba-auth-errors'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { PasswordInput } from '@/components/password-input'
import { PasswordStrengthMeter } from '../../password-strength-meter'

// Mirrors the backend StrongPasswordConstraint
// (apps/backend/src/auth/validators/password.validator.ts) exactly, so the
// user gets the failure here instead of a round-trip: min 8 chars, one
// uppercase, one lowercase, one number, one special character.
const formSchema = z
  .object({
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters long.')
      .regex(/[A-Z]/, 'Password must include an uppercase letter.')
      .regex(/[a-z]/, 'Password must include a lowercase letter.')
      .regex(/[0-9]/, 'Password must include a number.')
      .regex(
        /[!@#$%^&*()_+\-=[\]{}|;':",./<>?]/,
        'Password must include a special character.',
      ),
    confirmPassword: z.string().min(1, 'Please confirm your new password.'),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: "Passwords don't match.",
    path: ['confirmPassword'],
  })

// BA native reset (D7=B): the token arrives as `?token=` on the emailed
// link (the service redirects `/reset-password/:token` to this page with
// `?token=` or `?error=INVALID_TOKEN`). Resetting the password revokes
// every other session (`revokeSessionsOnPasswordReset`, service-side).
type ResetPasswordFormProps = React.HTMLAttributes<HTMLFormElement> & {
  /** Reset token from the emailed link's `?token=` search param. */
  token: string
}

export function ResetPasswordForm({
  token,
  className,
  ...props
}: ResetPasswordFormProps) {
  const navigate = useNavigate()
  const [isLoading, setIsLoading] = useState(false)
  const [serverError, setServerError] = useState<string | null>(null)
  const [shake, setShake] = useState(false)

  const form = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues: { password: '', confirmPassword: '' },
  })

  const newPassword = form.watch('password')

  async function onSubmit(data: z.infer<typeof formSchema>) {
    setIsLoading(true)
    setServerError(null)

    try {
      const { error } = await authClient.resetPassword({
        newPassword: data.password,
        token,
      })
      if (error) throw error
      toast.success('Password has been reset successfully')
      navigate({ to: '/sign-in' })
    } catch (error: any) {
      const message = baErrorMessage(
        error,
        'Could not reset your password. Please try again.',
      )
      setServerError(message)
      toast.error(message)
      setShake(true)
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit(onSubmit)}
        className={cn('auth-step grid gap-2', shake && 'auth-shake', className)}
        onAnimationEnd={() => setShake(false)}
        {...props}
      >
        <FormField
          control={form.control}
          name='password'
          render={({ field }) => (
            <FormItem>
              <FormLabel>New Password</FormLabel>
              <FormControl>
                <PasswordInput
                  autoComplete='new-password'
                  placeholder='********'
                  className='auth-field'
                  {...field}
                />
              </FormControl>
              <FormMessage />
              <PasswordStrengthMeter password={newPassword} />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name='confirmPassword'
          render={({ field }) => (
            <FormItem>
              <FormLabel>Confirm New Password</FormLabel>
              <FormControl>
                <PasswordInput
                  autoComplete='new-password'
                  placeholder='********'
                  className='auth-field'
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        {serverError && (
          <p role='alert' className='text-sm text-destructive'>
            <span>{serverError}</span>{' '}
            <Link
              to='/forgot-password'
              className='auth-link underline underline-offset-4'
            >
              Request a new link.
            </Link>
          </p>
        )}
        <Button className='auth-btn auth-btn-primary mt-2' disabled={isLoading}>
          Reset Password
          {isLoading ? <EcoMateLoader size='sm' className='text-white dark:text-white' /> : <ArrowRight />}
        </Button>
      </form>
    </Form>
  )
}
