import { DataTypes, Model } from 'sequelize';
import sequelize from '../sequelize';

export class QueuedMessageModel extends Model {
    declare id: string;
    declare direction: 'discord_to_fluxer' | 'fluxer_to_discord';
    declare channelLinkId: string;
    declare sourceMessageId: string;
    declare deliveredMessageId: string | null;
    declare payload: string;
    declare uncertain: boolean;
    declare retryAfter: Date | null;
    declare retryCount: number;
    declare lastError: string | null;
    declare createdAt: Date;
}

QueuedMessageModel.init(
    {
        id: {
            type: DataTypes.UUID,
            primaryKey: true,
            defaultValue: DataTypes.UUIDV4,
        },
        direction: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        channelLinkId: {
            type: DataTypes.UUID,
            allowNull: false,
        },
        sourceMessageId: {
            type: DataTypes.STRING,
            allowNull: false,
        },
        deliveredMessageId: { type: DataTypes.STRING, allowNull: true },
        uncertain: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: false,
        },
        retryAfter: { type: DataTypes.DATE, allowNull: true },
        payload: {
            type: DataTypes.TEXT,
            allowNull: false,
        },
        retryCount: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 0,
        },
        lastError: {
            type: DataTypes.TEXT,
            allowNull: true,
        },
    },
    {
        sequelize,
        tableName: 'queued_messages',
        createdAt: 'createdAt',
        updatedAt: false,
        indexes: [
            {
                fields: ['direction', 'createdAt'],
            },
            {
                unique: true,
                name: 'queued_message_source',
                fields: ['direction', 'sourceMessageId'],
            },
        ],
    }
);
