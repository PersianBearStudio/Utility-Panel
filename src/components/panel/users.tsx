'use client'

import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Badge } from '@/components/ui/badge'
import { useToast } from '@/hooks/use-toast'
import { api, fmtDate, type SessionUser } from './types'
import { KeyRound, Loader2, ShieldCheck, Trash2, UserPlus, Users as UsersIcon } from 'lucide-react'
import { useI18n, localizeApiError } from '@/i18n'

export type PanelUser = {
  id: string
  username: string
  role: 'ADMIN' | 'USER'
  createdAt: string
  lastLoginAt: string | null
}

/** Administrator-only user management: list, create, roles, resets, deletes. */
export function UsersSection({ me }: { me: SessionUser }) {
  const i18n = useI18n()
  const { t } = i18n
  const [users, setUsers] = useState<PanelUser[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const { toast } = useToast()

  // create form
  const [newUsername, setNewUsername] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [newRole, setNewRole] = useState<'ADMIN' | 'USER'>('USER')
  const [creating, setCreating] = useState(false)

  // reset dialog
  const [resetTarget, setResetTarget] = useState<PanelUser | null>(null)
  const [resetNewPassword, setResetNewPassword] = useState('')
  const [resetting, setResetting] = useState(false)

  // delete dialog
  const [deleteTarget, setDeleteTarget] = useState<PanelUser | null>(null)
  const [deleting, setDeleting] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const data = await api<{ users: PanelUser[] }>('/api/users')
      setUsers(data.users ?? [])
      setError(null)
    } catch (err: any) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial user list fetch; setState happens after async fetch
    refresh()
  }, [refresh])

  async function createUser(e?: React.FormEvent) {
    e?.preventDefault()
    if (creating || !newUsername || !newPassword) return
    setCreating(true)
    try {
      await api('/api/users', {
        method: 'POST',
        body: JSON.stringify({ username: newUsername, password: newPassword, role: newRole }),
      })
      toast({ title: t('users.created'), description: t('users.createdDescription', { user: newUsername }) })
      setNewUsername('')
      setNewPassword('')
      refresh()
    } catch (err: any) {
      toast({ title: t('users.createFailed'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setCreating(false)
    }
  }

  async function changeRole(user: PanelUser, role: string) {
    try {
      await api(`/api/users/${user.id}`, { method: 'PATCH', body: JSON.stringify({ role }) })
      toast({
        title: t('users.roleUpdated'),
        description: role === 'ADMIN' ? t('users.roleAdminDescription', { user: user.username }) : t('users.roleUserDescription', { user: user.username }),
      })
      refresh()
    } catch (err: any) {
      toast({ title: t('users.roleFailed'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
      refresh()
    }
  }

  async function resetPassword(e?: React.FormEvent) {
    e?.preventDefault()
    if (!resetTarget || resetting || !resetNewPassword) return
    setResetting(true)
    try {
      await api(`/api/users/${resetTarget.id}/password`, {
        method: 'POST',
        body: JSON.stringify({ newPassword: resetNewPassword }),
      })
      toast({ title: t('users.resetDone'), description: t('users.resetDoneDescription', { user: resetTarget.username }) })
      setResetTarget(null)
      setResetNewPassword('')
    } catch (err: any) {
      toast({ title: t('users.resetFailed'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setResetting(false)
    }
  }

  async function deleteUser() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      const res = await api<{ removedJobs: number }>(`/api/users/${deleteTarget.id}`, { method: 'DELETE' })
      toast({
        title: t('users.deleteDone'),
        description: t('users.deleteDoneDescription', {
          user: deleteTarget.username,
          jobs: res.removedJobs ? t('users.deleteDoneJobs', { count: res.removedJobs }) : '',
        }),
      })
      setDeleteTarget(null)
      refresh()
    } catch (err: any) {
      toast({ title: t('users.deleteFailed'), description: localizeApiError(err.message, i18n), variant: 'destructive' })
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <UsersIcon className="h-4 w-4" aria-hidden /> {t('users.title')}
          </CardTitle>
          <CardDescription>{t('users.description')}</CardDescription>
        </CardHeader>
        <CardContent>
          {error && <p className="text-sm text-destructive mb-3">{error}</p>}
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {t('users.loading')}
            </div>
          ) : (
            <div className="overflow-x-auto max-h-96">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-start text-muted-foreground">
                    <th className="py-2 pe-3 font-medium">{t('users.col.username')}</th>
                    <th className="py-2 pe-3 font-medium">{t('users.col.role')}</th>
                    <th className="py-2 pe-3 font-medium hidden sm:table-cell">{t('users.col.created')}</th>
                    <th className="py-2 pe-3 font-medium hidden md:table-cell">{t('users.col.lastSignIn')}</th>
                    <th className="py-2 font-medium text-end">{t('users.col.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => {
                    const isMe = u.id === me.id
                    return (
                      <tr key={u.id} className="border-b last:border-0">
                        <td className="py-2 pe-3 font-medium">
                          {u.username}
                          {isMe && <span className="ms-2 text-xs text-muted-foreground">{t('users.you')}</span>}
                        </td>
                        <td className="py-2 pe-3">
                          {u.role === 'ADMIN' ? (
                            <Badge className="gap-1">
                              <ShieldCheck className="h-3 w-3" aria-hidden /> {t('users.role.admin')}
                            </Badge>
                          ) : (
                            <Badge variant="outline">{t('users.role.user')}</Badge>
                          )}
                        </td>
                        <td className="py-2 pe-3 text-muted-foreground hidden sm:table-cell">{fmtDate(u.createdAt)}</td>
                        <td className="py-2 pe-3 text-muted-foreground hidden md:table-cell">
                          {u.lastLoginAt ? fmtDate(u.lastLoginAt) : t('users.never')}
                        </td>
                        <td className="py-2 text-end">
                          <div className="inline-flex gap-2">
                            <Select value={u.role} onValueChange={(v) => changeRole(u, v)} disabled={isMe}>
                              <SelectTrigger className="h-8 w-28" aria-label={t('users.roleOf', { user: u.username })}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="USER">{t('users.role.user')}</SelectItem>
                                <SelectItem value="ADMIN">{t('users.role.admin')}</SelectItem>
                              </SelectContent>
                            </Select>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => setResetTarget(u)}
                              disabled={isMe}
                              title={isMe ? t('users.resetSelfHint') : t('users.resetHint')}
                            >
                              <KeyRound className="h-3.5 w-3.5" aria-hidden />
                              <span className="sr-only">{t('users.resetPasswordOf', { user: u.username })}</span>
                            </Button>
                            <Button
                              variant="outline"
                              size="sm"
                              className="text-destructive hover:text-destructive"
                              onClick={() => setDeleteTarget(u)}
                              disabled={isMe}
                              title={isMe ? t('users.deleteSelfHint') : t('users.deleteHint')}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden />
                              <span className="sr-only">{t('users.deleteOf', { user: u.username })}</span>
                            </Button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <UserPlus className="h-4 w-4" aria-hidden /> {t('users.createTitle')}
          </CardTitle>
          <CardDescription>{t('users.createDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={createUser} className="space-y-3 max-w-md">
            <div className="space-y-1.5">
              <Label htmlFor="new-username">{t('users.createUsername')}</Label>
              <Input
                id="new-username"
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                placeholder={t('users.createUsernamePlaceholder')}
                disabled={creating}
                required
                minLength={3}
                maxLength={32}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-password">{t('users.createPassword')}</Label>
              <Input
                id="new-password"
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder={t('users.createPasswordPlaceholder')}
                disabled={creating}
                required
                minLength={8}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-role">{t('users.createRole')}</Label>
              <Select value={newRole} onValueChange={(v) => setNewRole(v as 'ADMIN' | 'USER')}>
                <SelectTrigger id="new-role" className="w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="USER">{t('users.role.user')}</SelectItem>
                  <SelectItem value="ADMIN">{t('users.role.admin')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Button type="submit" disabled={creating || !newUsername || !newPassword}>
              {creating ? <Loader2 className="h-4 w-4 animate-spin me-1" aria-hidden /> : null}
              {t('users.createAction')}
            </Button>
          </form>
        </CardContent>
      </Card>

      {/* reset password dialog */}
      <Dialog open={!!resetTarget} onOpenChange={(open) => !open && setResetTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('users.resetTitle', { user: resetTarget?.username ?? '' })}</DialogTitle>
            <DialogDescription>{t('users.resetDescription', { user: resetTarget?.username ?? '' })}</DialogDescription>
          </DialogHeader>
          <form onSubmit={resetPassword} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="reset-password">{t('users.resetNewPassword')}</Label>
              <Input
                id="reset-password"
                type="password"
                value={resetNewPassword}
                onChange={(e) => setResetNewPassword(e.target.value)}
                placeholder={t('users.createPasswordPlaceholder')}
                disabled={resetting}
                required
                minLength={8}
                autoFocus
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setResetTarget(null)} disabled={resetting}>
                {t('archiver.cancel')}
              </Button>
              <Button type="submit" disabled={resetting || !resetNewPassword}>
                {resetting ? <Loader2 className="h-4 w-4 animate-spin me-1" aria-hidden /> : null}
                {t('users.resetPassword')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* delete confirmation */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('users.deleteTitle', { user: deleteTarget?.username ?? '' })}</AlertDialogTitle>
            <AlertDialogDescription>{t('users.deleteDescription')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>{t('archiver.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                deleteUser()
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleting}
            >
              {deleting ? <Loader2 className="h-4 w-4 animate-spin me-1" aria-hidden /> : null}
              {t('users.deleteAction')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
