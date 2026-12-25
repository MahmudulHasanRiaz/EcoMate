import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ShieldCheck } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { apiClient } from '@/lib/api-client'
import {
  isOwnerRole,
  NEVER_FORCED_ROLES,
  normalizeTenantMfaPolicy,
  TENANT_MFA_ROLES,
  type MfaPolicy,
  type TenantMfaPolicySettings,
  type TenantMfaRole,
} from '@/lib/mfa-policy'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Label } from '@/components/ui/label'

const ROLE_LABELS: Record<TenantMfaRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  employee: 'Employee',
  cashier: 'Cashier',
  packing_assistant: 'Packing Assistant',
  customer: 'Customer',
}

const POLICY_LABELS: Record<MfaPolicy, string> = {
  required: 'Required',
  optional: 'Optional',
  disabled: 'Disabled',
}

/**
 * Settings → Security: two-factor policy per tenant role.
 * Owner-only — hidden entirely for everyone else (nav + this page),
 * never a locked/read-only rendering. Staff and customer roles can
 * never be forced, so Required is disabled for them with a note.
 * A platform force (owner/admin) is shown read-only when set.
 */
export function SecuritySettings() {
  const role = useAuthStore((state) => state.auth.user?.role)
  const queryClient = useQueryClient()
  const [form, setForm] = useState<TenantMfaPolicySettings | null>(null)

  const { data, isLoading, isError } = useQuery({
    queryKey: ['mfa-policy'],
    queryFn: () =>
      apiClient
        .get('/settings/mfa-policy')
        .then((r) => normalizeTenantMfaPolicy(r.data)),
    enabled: isOwnerRole(role),
  })

  useEffect(() => {
    if (data) setForm(data)
  }, [data])

  const save = useMutation({
    mutationFn: (next: TenantMfaPolicySettings) =>
      apiClient
        .put('/settings/mfa-policy', { policy: next.policy })
        .then((r) => normalizeTenantMfaPolicy(r.data ?? next)),
    onSuccess: (next) => {
      setForm(next)
      queryClient.invalidateQueries({ queryKey: ['mfa-policy'] })
      toast.success('Security settings saved.')
    },
    onError: (error: any) =>
      toast.error(
        error?.response?.data?.message || 'Failed to save security settings',
      ),
  })

  if (!isOwnerRole(role)) return null

  return (
    <div className='grid gap-4'>
      <Card className='rounded-md'>
        <CardHeader>
          <CardTitle className='flex items-center gap-2 text-base'>
            <ShieldCheck className='h-4 w-4' />
            Two-factor authentication policy
          </CardTitle>
          <CardDescription>
            Required prompts enrolment at sign-in with no skip. Optional
            prompts with a skip. Disabled hides enrolment.
          </CardDescription>
        </CardHeader>
        <CardContent className='grid gap-4'>
          {isLoading || !form ? (
            isError ? (
              <p role='alert' className='text-sm text-destructive'>
                Could not load security settings. Please try again.
              </p>
            ) : (
              <EcoMateLoader size='sm' />
            )
          ) : (
            <>
              {TENANT_MFA_ROLES.map((tenantRole) => {
                const neverForced = NEVER_FORCED_ROLES.includes(tenantRole)
                const force =
                  tenantRole === 'owner' || tenantRole === 'admin'
                    ? form.platformForce[tenantRole]
                    : 'inherit'
                return (
                  <div
                    key={tenantRole}
                    className='grid gap-1.5 sm:max-w-sm'
                  >
                    <Label htmlFor={`mfa-policy-${tenantRole}`}>
                      {ROLE_LABELS[tenantRole]}
                    </Label>
                    <select
                      id={`mfa-policy-${tenantRole}`}
                      className='h-9 rounded-md border border-input bg-background px-2 text-sm'
                      value={form.policy[tenantRole]}
                      onChange={(event) =>
                        setForm((current) =>
                          current
                            ? {
                                ...current,
                                policy: {
                                  ...current.policy,
                                  [tenantRole]: event.target
                                    .value as MfaPolicy,
                                },
                              }
                            : current,
                        )
                      }
                    >
                      <option value='required' disabled={neverForced}>
                        Required
                      </option>
                      <option value='optional'>Optional</option>
                      <option value='disabled'>Disabled</option>
                    </select>
                    {neverForced && (
                      <p className='text-xs text-muted-foreground'>
                        {ROLE_LABELS[tenantRole]} accounts are never forced
                        to use two-factor authentication.
                      </p>
                    )}
                    {force !== 'inherit' && (
                      <p className='text-xs text-muted-foreground'>
                        Platform policy: {POLICY_LABELS[force]} (effective:{' '}
                        {POLICY_LABELS[form.effective[tenantRole]]}). This is
                        set by the platform and cannot be changed here.
                      </p>
                    )}
                  </div>
                )
              })}
              <Button
                className='w-fit'
                disabled={save.isPending}
                onClick={() => form && save.mutate(form)}
              >
                {save.isPending ? (
                  <EcoMateLoader size='sm' className='text-white dark:text-white' />
                ) : null}
                Save security settings
              </Button>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
