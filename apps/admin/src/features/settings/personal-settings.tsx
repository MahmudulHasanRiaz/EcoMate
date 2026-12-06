import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { AlertTriangle, Check, KeyRound, Download, Monitor, Moon, Palette, Save, ShieldCheck, Sun, User } from 'lucide-react'
import { apiClient } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { useTheme } from '@/context/theme-provider'
import { usePwaInstall } from '@/lib/pwa'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { PasswordInput } from '@/components/password-input'
import { cn } from '@/lib/utils'

export type PersonalSettingsSection = 'profile' | 'security' | 'preferences'

export function isPersonalSettingsSection(
  value: unknown
): value is PersonalSettingsSection {
  return value === 'profile' || value === 'security' || value === 'preferences'
}

interface MyProfile {
  id: string
  firstName?: string | null
  lastName?: string | null
  username?: string | null
  email: string
  phoneNumber?: string | null
  role: string
  isEmployee?: boolean
}

/**
 * User-profile settings only — never panel/store/app settings.
 *
 * Hierarchy: Profile (real identity via GET/PUT /auth/me), Security
 * (password), Preferences (the real app theme). The old generic tabs
 * (username/bio/DOB/language/font/display/notification toggles) only
 * wrote a UserSettings row that nothing ever applied, so they were
 * removed rather than kept as fake controls. Employee attendance,
 * leave and compensation live in My Profile, not here.
 */
export function PersonalSettings({
  initialSection = 'profile',
}: {
  initialSection?: PersonalSettingsSection
}) {
  const navigate = useNavigate()
  const [section, setSection] = useState<PersonalSettingsSection>(initialSection)

  useEffect(() => {
    setSection(initialSection)
  }, [initialSection])

  const { data, isLoading, isError } = useQuery({
    queryKey: ['auth', 'me', 'personal-settings'],
    queryFn: () => apiClient.get<MyProfile>('/auth/me').then((r) => r.data),
  })

  const changeSection = (value: string) => {
    if (!isPersonalSettingsSection(value)) return
    setSection(value)
    navigate({
      to: '/op/settings/personal',
      search: { section: value },
      replace: true,
    })
  }

  if (isLoading) {
    return (
      <div className='flex justify-center py-12'>
        <EcoMateLoader size='lg' />
      </div>
    )
  }

  return (
    <div className='mx-auto w-full max-w-2xl'>
      <div className='mb-5'>
        <h2 className='text-xl font-bold tracking-tight'>Profile Settings</h2>
        <p className='mt-0.5 text-[13px] text-muted-foreground'>
          Your account, security and preferences.
        </p>
      </div>
      <Tabs value={section} onValueChange={changeSection}>
        <TabsList className='mb-4 grid w-full grid-cols-3 sm:inline-flex sm:w-auto'>
          <TabsTrigger value='profile'>
            <User className='me-1 size-4' /> Profile
          </TabsTrigger>
          <TabsTrigger value='security'>
            <ShieldCheck className='me-1 size-4' /> Security
          </TabsTrigger>
          <TabsTrigger value='preferences'>
            <Palette className='me-1 size-4' /> Preferences
          </TabsTrigger>
        </TabsList>

        <TabsContent value='profile'>
          {isError || !data ? (
            <Card className='rounded-md'>
              <CardContent className='py-6 text-sm text-muted-foreground'>
                Could not load your profile. Please reload and try again.
              </CardContent>
            </Card>
          ) : (
            <ProfileForm key={data.id} data={data} />
          )}
        </TabsContent>
        <TabsContent value='security'>
          <SecurityForm email={data?.email} />
        </TabsContent>
        <TabsContent value='preferences'>
          <PreferencesForm />
        </TabsContent>
      </Tabs>
    </div>
  )
}

function ProfileForm({ data }: { data: MyProfile }) {
  const queryClient = useQueryClient()
  const setUser = useAuthStore((s) => s.auth.setUser)
  const currentUser = useAuthStore((s) => s.auth.user)
  const [firstName, setFirstName] = useState(data.firstName || '')
  const [lastName, setLastName] = useState(data.lastName || '')
  const [email, setEmail] = useState(data.email || '')
  const [phoneNumber, setPhoneNumber] = useState(data.phoneNumber || '')

  const saveMut = useMutation({
    mutationFn: (payload: {
      firstName: string
      lastName: string
      email: string
      phoneNumber?: string
    }) => apiClient.put<MyProfile>('/auth/me', payload),
    onSuccess: (response) => {
      const updated = response.data
      queryClient.invalidateQueries({ queryKey: ['auth', 'me', 'personal-settings'] })
      if (currentUser) {
        setUser({
          ...currentUser,
          email: updated.email,
          firstName: updated.firstName || undefined,
          lastName: updated.lastName || undefined,
          username: updated.username || undefined,
        })
      }
      toast.success('Profile updated')
    },
    onError: (err: any) =>
      toast.error(err?.response?.data?.message || 'Failed to update profile'),
  })

  const dirty =
    firstName !== (data.firstName || '') ||
    lastName !== (data.lastName || '') ||
    email !== (data.email || '') ||
    phoneNumber !== (data.phoneNumber || '')

  return (
    <Card className='rounded-md'>
      <CardHeader className='pb-3'>
        <CardTitle className='text-base'>Profile</CardTitle>
        <CardDescription>Your name and contact details.</CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <div className='grid gap-3 sm:grid-cols-2'>
          <div className='space-y-1.5'>
            <Label htmlFor='profile-first-name'>First name</Label>
            <Input
              id='profile-first-name'
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              autoComplete='given-name'
            />
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='profile-last-name'>Last name</Label>
            <Input
              id='profile-last-name'
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
              autoComplete='family-name'
            />
          </div>
        </div>
        <div className='space-y-1.5'>
          <Label htmlFor='profile-email'>Email</Label>
          <Input
            id='profile-email'
            type='email'
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete='email'
          />
        </div>
        <div className='space-y-1.5'>
          <Label htmlFor='profile-phone'>Phone</Label>
          <Input
            id='profile-phone'
            type='tel'
            value={phoneNumber}
            onChange={(e) => setPhoneNumber(e.target.value)}
            autoComplete='tel'
          />
        </div>
        <div className='grid gap-3 sm:grid-cols-2'>
          {data.username && (
            <div className='space-y-1.5'>
              <Label>Username</Label>
              <Input value={data.username} disabled readOnly />
            </div>
          )}
          <div className='space-y-1.5'>
            <Label>Role</Label>
            <Input value={String(data.role).replace(/_/g, ' ')} disabled readOnly className='capitalize' />
          </div>
        </div>
        <Button
          size='sm'
          disabled={!dirty || saveMut.isPending || !email.trim()}
          onClick={() =>
            saveMut.mutate({
              firstName: firstName.trim(),
              lastName: lastName.trim(),
              email: email.trim(),
              ...(phoneNumber.trim() ? { phoneNumber: phoneNumber.trim() } : {}),
            })
          }
        >
          {saveMut.isPending ? (
            <EcoMateLoader size='sm' className='me-1 text-white dark:text-white' />
          ) : (
            <Save className='me-1 size-4' />
          )}
          Save profile
        </Button>
      </CardContent>
    </Card>
  )
}

function SecurityForm({ email }: { email?: string }) {
  const [cpw, setCpw] = useState({ current: '', newPass: '', confirm: '' })
  const pwMut = useMutation({
    mutationFn: (d: { currentPassword: string; newPassword: string }) =>
      apiClient.post('/auth/change-password', d),
    onSuccess: () => {
      toast.success('Password changed successfully')
      setCpw({ current: '', newPass: '', confirm: '' })
    },
    onError: (err: any) =>
      toast.error(err?.response?.data?.message || 'Failed to change password'),
  })

  const canSubmit =
    cpw.current &&
    cpw.newPass &&
    cpw.newPass === cpw.confirm &&
    cpw.newPass.length >= 6

  return (
    <Card className='rounded-md'>
      <CardHeader className='pb-3'>
        <CardTitle className='flex items-center gap-2 text-base'>
          <KeyRound className='size-4' /> Password
        </CardTitle>
        <CardDescription>
          Change the password for {email || 'your account'}.
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        {pwMut.isSuccess && (
          <div className='flex items-start gap-2 rounded-md bg-amber-50 p-3 text-sm text-amber-700 dark:bg-amber-950 dark:text-amber-300'>
            <AlertTriangle className='mt-0.5 size-4 shrink-0' />
            <span>You have been logged out from all other devices for security.</span>
          </div>
        )}
        <div className='space-y-1.5'>
          <Label htmlFor='security-current-password'>Current password</Label>
          <PasswordInput
            id='security-current-password'
            autoComplete='current-password'
            value={cpw.current}
            onChange={(e) => setCpw((p) => ({ ...p, current: e.target.value }))}
          />
        </div>
        <div className='space-y-1.5'>
          <Label htmlFor='security-new-password'>New password</Label>
          <PasswordInput
            id='security-new-password'
            autoComplete='new-password'
            value={cpw.newPass}
            onChange={(e) => setCpw((p) => ({ ...p, newPass: e.target.value }))}
          />
        </div>
        <div className='space-y-1.5'>
          <Label htmlFor='security-confirm-password'>Confirm new password</Label>
          <PasswordInput
            id='security-confirm-password'
            autoComplete='new-password'
            value={cpw.confirm}
            onChange={(e) => setCpw((p) => ({ ...p, confirm: e.target.value }))}
          />
          {cpw.confirm && cpw.newPass !== cpw.confirm && (
            <p className='text-xs text-destructive'>Passwords do not match</p>
          )}
        </div>
        <Button
          size='sm'
          disabled={!canSubmit || pwMut.isPending}
          onClick={() =>
            pwMut.mutate({
              currentPassword: cpw.current,
              newPassword: cpw.newPass,
            })
          }
        >
          {pwMut.isPending ? (
            <EcoMateLoader size='sm' className='me-1 text-white dark:text-white' />
          ) : (
            <Save className='me-1 size-4' />
          )}
          Update password
        </Button>
      </CardContent>
    </Card>
  )
}

const THEME_OPTIONS = [
  { value: 'system', label: 'System', icon: Monitor },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'light', label: 'Light', icon: Sun },
] as const

function PreferencesForm() {
  const { theme, setTheme } = useTheme()
  const pwaInstall = usePwaInstall()
  return (
    <Card className='rounded-md'>
      <CardHeader className='pb-3'>
        <CardTitle className='text-base'>Preferences</CardTitle>
        <CardDescription>How EcoMate looks for you on this device.</CardDescription>
      </CardHeader>
      <CardContent className='space-y-3'>
        <div className='space-y-1.5'>
          <Label>Theme</Label>
          <div className='grid grid-cols-3 gap-2' role='radiogroup' aria-label='Theme'>
            {THEME_OPTIONS.map(({ value, label, icon: Icon }) => {
              const active = theme === value
              return (
                <button
                  key={value}
                  type='button'
                  role='radio'
                  aria-checked={active}
                  onClick={() => setTheme(value)}
                  className={cn(
                    'flex h-9 items-center justify-center gap-1.5 rounded-md border px-2 text-[13px] font-medium transition-colors',
                    active
                      ? 'border-primary/50 bg-primary-soft text-primary-ink'
                      : 'border-border text-muted-foreground hover:bg-accent hover:text-foreground'
                  )}
                >
                  <Icon className='size-4' />
                  {label}
                  {active && <Check className='size-3.5' />}
                </button>
              )
            })}
          </div>
          <p className='text-xs text-muted-foreground'>
            Applies immediately and stays in sync with the theme option in your
            account menu.
          </p>
        </div>
        {(pwaInstall.canPrompt || pwaInstall.showIosGuidance) && (
          <div className='flex items-center justify-between gap-3 border-t pt-3'>
            <div>
              <p className='text-sm font-medium'>Install app</p>
              <p className='text-xs text-muted-foreground'>
                {pwaInstall.canPrompt
                  ? 'Open this admin panel like an app, without the browser bar.'
                  : 'Tap Share, then Add to Home Screen.'}
              </p>
            </div>
            {pwaInstall.canPrompt && (
              <Button
                type='button'
                size='sm'
                onClick={() => void pwaInstall.promptInstall()}
              >
                <Download className='me-1 size-4' /> Install
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
