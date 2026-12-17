import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
    ArrowLeftRight,
    PackageOpen,
    PackageX,
    Plus,
    Trash,
} from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardPanel } from '@/components/ui/card';
import {
    Combobox,
    ComboboxEmpty,
    ComboboxInput,
    ComboboxItem,
    ComboboxList,
    ComboboxPopup,
} from '@/components/ui/combobox';
import {
    Dialog,
    DialogClose,
    DialogFooter,
    DialogHeader,
    DialogPanel,
    DialogPopup,
    DialogTitle,
    DialogTrigger,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { toastManager } from '@/components/ui/toast-manager';
import {
    useCreateGuildLink,
    useDeleteGuildLink,
    useGuilds,
    useInviteLink,
    useMe,
} from '@/api/client';
import type {
    GuildSummary,
    GuildPair,
    GuildsResponse,
} from '../../../src/modules/web/types';
import GuildIcon from '../components/GuildIcon';
import { Layout } from '../components/Layout';
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '../components/ui/empty';
import { FluxerIcon } from '../icons/FluxerIcon';
import { DiscordIcon } from '../icons/DiscordIcon';
import {
    AlertDialog,
    AlertDialogClose,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogPopup,
    AlertDialogTitle,
    AlertDialogTrigger,
} from '@/components/ui/alert-dialog';

function GuildOptionRow({ guild }: { guild: GuildSummary }) {
    return (
        <div className="flex min-w-0 items-center gap-2">
            <GuildIcon guild={guild} className="size-5" />
            <span className="min-w-0 flex-1 truncate">{guild.name}</span>
            {!guild.botPresent && (
                <PackageX
                    aria-label="BananaFederation not installed"
                    className="text-muted-foreground size-3.5 shrink-0"
                />
            )}
        </div>
    );
}

function GuildComboboxAddon({
    guild,
    type,
}: {
    guild: GuildSummary | undefined;
    type: 'discord' | 'fluxer';
}) {
    if (!guild) {
        if (type === 'discord')
            return <DiscordIcon aria-hidden="true" className="size-4.5" />;
        else if (type === 'fluxer')
            return <FluxerIcon aria-hidden="true" className="size-4.5" />;
        else return null;
    }
    return <GuildIcon guild={guild} className="size-4.5" />;
}

function InviteHint({
    platform,
    guild,
}: {
    platform: 'discord' | 'fluxer';
    guild: GuildSummary;
}) {
    const inviteLink = useInviteLink();
    return (
        <Alert variant="warning" className="mt-1.5">
            <PackageX />
            <AlertDescription className="gap-2">
                <span>BananaFederation isn't in {guild.name} yet.</span>
                <Button
                    size="xs"
                    className="self-start"
                    loading={inviteLink.isPending}
                    onClick={() =>
                        inviteLink.mutate(
                            { platform, guildId: guild.id },
                            {
                                onSuccess: (data) =>
                                    window.open(data.url, '_blank', 'noopener'),
                                onError: (err) =>
                                    toastManager.add({
                                        title: 'Could not build invite link',
                                        description: err.message,
                                    }),
                            }
                        )
                    }
                >
                    Invite bot
                </Button>
            </AlertDescription>
        </Alert>
    );
}

function sortByBotPresent(a: GuildSummary, b: GuildSummary) {
    return Number(b.botPresent) - Number(a.botPresent);
}

function CreateGuildLinkDialog({
    discordGuilds,
    fluxerGuilds,
}: {
    discordGuilds: GuildSummary[];
    fluxerGuilds: GuildSummary[];
}) {
    const [open, setOpen] = useState(false);
    const [discordId, setDiscordId] = useState<string | null>(null);
    const [fluxerId, setFluxerId] = useState<string | null>(null);
    const createGuildLink = useCreateGuildLink();

    const discordItems = [...discordGuilds]
        .sort(sortByBotPresent)
        .map((guild) => ({ label: guild.name, value: guild.id, guild }));
    const fluxerItems = [...fluxerGuilds]
        .sort(sortByBotPresent)
        .map((guild) => ({ label: guild.name, value: guild.id, guild }));

    const selectedDiscordItem =
        discordItems.find((i) => i.value === discordId) ?? null;
    const selectedFluxerItem =
        fluxerItems.find((i) => i.value === fluxerId) ?? null;

    const discordNeedsInvite =
        selectedDiscordItem !== null && !selectedDiscordItem.guild.botPresent;
    const fluxerNeedsInvite =
        selectedFluxerItem !== null && !selectedFluxerItem.guild.botPresent;

    return (
        <Dialog
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (!next) {
                    setDiscordId(null);
                    setFluxerId(null);
                }
            }}
        >
            <DialogTrigger render={<Button />}>
                <Plus aria-hidden="true" />
                Link a server
            </DialogTrigger>
            <DialogPopup className="sm:max-w-2xl">
                <DialogHeader>
                    <DialogTitle>
                        Link a Discord server to a Fluxer guild
                    </DialogTitle>
                </DialogHeader>
                <DialogPanel className="flex flex-col gap-4">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto_1fr]">
                        <div className="flex flex-col gap-1.5">
                            <label className="text-sm font-medium">
                                Discord server
                            </label>
                            <Combobox
                                items={discordItems}
                                value={selectedDiscordItem}
                                onValueChange={(item) =>
                                    setDiscordId(item?.value ?? null)
                                }
                            >
                                <ComboboxInput
                                    placeholder="Search Discord servers..."
                                    startAddon={
                                        <GuildComboboxAddon
                                            guild={selectedDiscordItem?.guild}
                                            type="discord"
                                        />
                                    }
                                />
                                <ComboboxPopup>
                                    <ComboboxEmpty>
                                        No servers found.
                                    </ComboboxEmpty>
                                    <ComboboxList>
                                        {(item) => (
                                            <ComboboxItem
                                                key={item.value}
                                                value={item}
                                            >
                                                <GuildOptionRow
                                                    guild={item.guild}
                                                />
                                            </ComboboxItem>
                                        )}
                                    </ComboboxList>
                                </ComboboxPopup>
                            </Combobox>
                            {selectedDiscordItem && discordNeedsInvite && (
                                <InviteHint
                                    platform="discord"
                                    guild={selectedDiscordItem.guild}
                                />
                            )}
                        </div>

                        <div className="text-muted-foreground hidden items-center justify-center pt-7 sm:flex">
                            <ArrowLeftRight
                                aria-hidden="true"
                                className="size-5"
                            />
                        </div>

                        <div className="flex flex-col gap-1.5">
                            <label className="text-sm font-medium">
                                Fluxer guild
                            </label>
                            <Combobox
                                items={fluxerItems}
                                value={selectedFluxerItem}
                                onValueChange={(item) =>
                                    setFluxerId(item?.value ?? null)
                                }
                            >
                                <ComboboxInput
                                    placeholder="Search Fluxer guilds..."
                                    startAddon={
                                        <GuildComboboxAddon
                                            guild={selectedFluxerItem?.guild}
                                            type="fluxer"
                                        />
                                    }
                                />
                                <ComboboxPopup>
                                    <ComboboxEmpty>
                                        No guilds found.
                                    </ComboboxEmpty>
                                    <ComboboxList>
                                        {(item) => (
                                            <ComboboxItem
                                                key={item.value}
                                                value={item}
                                            >
                                                <GuildOptionRow
                                                    guild={item.guild}
                                                />
                                            </ComboboxItem>
                                        )}
                                    </ComboboxList>
                                </ComboboxPopup>
                            </Combobox>
                            {selectedFluxerItem && fluxerNeedsInvite && (
                                <InviteHint
                                    platform="fluxer"
                                    guild={selectedFluxerItem.guild}
                                />
                            )}
                        </div>
                    </div>
                </DialogPanel>
                <DialogFooter>
                    <DialogClose render={<Button variant="ghost" />}>
                        Cancel
                    </DialogClose>
                    <Button
                        type="button"
                        disabled={
                            !discordId ||
                            !fluxerId ||
                            discordNeedsInvite ||
                            fluxerNeedsInvite
                        }
                        loading={createGuildLink.isPending}
                        onClick={() => {
                            if (!discordId || !fluxerId) return;
                            createGuildLink.mutate(
                                {
                                    discordGuildId: discordId,
                                    fluxerGuildId: fluxerId,
                                },
                                {
                                    onSuccess: () => {
                                        toastManager.add({
                                            type: 'success',
                                            title: 'Servers linked',
                                        });
                                        setOpen(false);
                                    },
                                    onError: (err) =>
                                        toastManager.add({
                                            type: 'error',
                                            title: 'Could not link servers',
                                            description: err.message,
                                        }),
                                }
                            );
                        }}
                    >
                        Link servers
                    </Button>
                </DialogFooter>
            </DialogPopup>
        </Dialog>
    );
}

type RemoveLink = ReturnType<typeof useDeleteGuildLink>;

function UnlinkServers({
    pair,
    remove,
}: {
    pair: GuildPair;
    remove: RemoveLink;
}) {
    const unlink = () =>
        remove.mutate(pair.guildLinkId, {
            onError: (err) =>
                toastManager.add({
                    title: 'Could not unlink servers',
                    description: err.message,
                }),
        });
    return (
        <AlertDialog>
            <AlertDialogTrigger
                render={
                    <Button
                        aria-label="Unlink servers"
                        variant="destructive-outline"
                        disabled={remove.isPending}
                    />
                }
            >
                <Trash aria-hidden="true" />
            </AlertDialogTrigger>
            <AlertDialogPopup>
                <AlertDialogHeader>
                    <AlertDialogTitle>Unlink these servers?</AlertDialogTitle>
                    <AlertDialogDescription className="wrap-anywhere">
                        This removes the bridge between {pair.discord.name} and{' '}
                        {pair.fluxer.name}, including all channel links between
                        them.
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogClose render={<Button variant="ghost" />}>
                        Cancel
                    </AlertDialogClose>
                    <AlertDialogClose
                        render={
                            <Button
                                variant="destructive"
                                disabled={remove.isPending}
                            />
                        }
                        onClick={unlink}
                    >
                        Unlink servers
                    </AlertDialogClose>
                </AlertDialogFooter>
            </AlertDialogPopup>
        </AlertDialog>
    );
}

function ServerLabel({ guild }: { guild: GuildSummary }) {
    return (
        <span className="flex min-w-0 items-center gap-2">
            <GuildIcon guild={guild} />
            <span className="truncate" title={guild.name}>
                {guild.name}
            </span>
            {!guild.botPresent && <Badge variant="warning">Bot missing</Badge>}
        </span>
    );
}

function ServerPair({ pair, remove }: { pair: GuildPair; remove: RemoveLink }) {
    return (
        <Card>
            <CardPanel className="flex items-center justify-between gap-4 p-4">
                <Link
                    to={`/guilds/${pair.guildLinkId}`}
                    className="grid min-w-0 flex-1 gap-2 sm:grid-cols-[1fr_auto_1fr] sm:items-center sm:gap-6"
                >
                    <ServerLabel guild={pair.discord} />
                    <span
                        aria-hidden="true"
                        className="hidden text-muted-foreground sm:inline"
                    >
                        &harr;
                    </span>
                    <ServerLabel guild={pair.fluxer} />
                </Link>
                <UnlinkServers pair={pair} remove={remove} />
            </CardPanel>
        </Card>
    );
}

function ServerList({
    guilds,
    connected,
}: {
    guilds: GuildsResponse;
    connected: boolean;
}) {
    const remove = useDeleteGuildLink();
    const { linkedPairs, unlinkedDiscordGuilds, unlinkedFluxerGuilds } = guilds;
    const action =
        connected &&
        unlinkedDiscordGuilds.length > 0 &&
        unlinkedFluxerGuilds.length > 0 ? (
            <CreateGuildLinkDialog
                discordGuilds={unlinkedDiscordGuilds}
                fluxerGuilds={unlinkedFluxerGuilds}
            />
        ) : null;
    return (
        <div className="flex flex-col gap-8">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <h1 className="text-xl font-semibold">Bridged servers</h1>
                {linkedPairs.length > 0 && action}
            </div>
            <section className="flex flex-col gap-3">
                {linkedPairs.length === 0 && (
                    <Empty>
                        <EmptyHeader>
                            <EmptyMedia variant="icon">
                                <PackageOpen />
                            </EmptyMedia>
                            <EmptyTitle>No bridged servers</EmptyTitle>
                            <EmptyDescription>
                                {connected
                                    ? "You haven't linked any Discord and Fluxer servers yet."
                                    : 'Connect your other account to link servers.'}
                            </EmptyDescription>
                        </EmptyHeader>
                        {action && <EmptyContent>{action}</EmptyContent>}
                    </Empty>
                )}
                {linkedPairs.map((pair) => (
                    <ServerPair
                        key={pair.guildLinkId}
                        pair={pair}
                        remove={remove}
                    />
                ))}
            </section>
        </div>
    );
}

export function Home() {
    const { data: me } = useMe();
    const { data, isError, refetch } = useGuilds(
        Boolean(me?.discord || me?.fluxer)
    );
    return (
        <Layout requiredAuth="either">
            {isError ? (
                <div className="grid justify-items-start gap-3">
                    <p role="alert">Could not load your servers.</p>
                    <Button onClick={() => void refetch()}>Try again</Button>
                </div>
            ) : data ? (
                <ServerList
                    guilds={data}
                    connected={!!me?.discord && !!me.fluxer}
                />
            ) : (
                <Skeleton
                    className="h-24 w-full rounded-lg"
                    aria-label="Loading servers"
                />
            )}
        </Layout>
    );
}
