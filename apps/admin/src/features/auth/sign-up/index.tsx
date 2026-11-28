import { Card, CardContent } from '@/components/ui/card'
import { AuthLayout } from '../auth-layout'
import { AuthBrandHeader } from '../auth-brand-header'
import { AuthCardFooter } from '../auth-card-footer'
import { SocialSignIn } from '../sign-in/components/social-sign-in'
import { SignUpForm } from './components/sign-up-form'

/**
 * Tenant admin sign-up (login round 3) — restructured to the SAME
 * design language as the redesigned sign-in, which it never got:
 * one compact 400px floating card, the brand header (with the
 * EcoMate-logo fallback) first inside the card, the same
 * configured-only social row (icon + name, sized by count), the
 * same 34px / 3px fields and button, the same bottom strips
 * ("Already have an account? Sign in" + the distinct "Secured by
 * EcoMate" strip), Terms / Privacy in the PAGE footer only (never
 * inside the card). One short title, no description paragraph.
 *
 * Behaviour is unchanged: the form still creates a CUSTOMER account
 * via the central service and sends the user to sign-in with
 * `?registered=1`. A social sign-up lands on the same sign-in page
 * with the same flag — it never lands in the admin shell.
 */
export function SignUp() {
  return (
    <AuthLayout>
      <Card className='w-full max-w-[400px] gap-4 rounded-[3px]'>
        <CardContent className='px-5'>
          <div className='mb-4'>
            <AuthBrandHeader />
          </div>
          <div className='grid gap-4'>
            <SocialSignIn
              mode='sign-up'
              redirectTo='/sign-in?registered=1'
            />
            <h1 className='text-base font-medium tracking-tight'>
              Create an account
            </h1>
            <SignUpForm />
          </div>
        </CardContent>
        <AuthCardFooter showSignIn />
      </Card>
    </AuthLayout>
  )
}
