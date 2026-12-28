package com.integrate.app.data.db

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase

@Database(
    entities = [
        TrackedAppEntity::class,
        SessionEntity::class,
        ScreenshotFrameEntity::class
    ],
    version = 1,
    exportSchema = false
)
abstract class TrackDatabase : RoomDatabase() {
    abstract fun trackedAppDao(): TrackedAppDao
    abstract fun sessionDao(): SessionDao
    abstract fun screenshotFrameDao(): ScreenshotFrameDao

    companion object {
        @Volatile
        private var instance: TrackDatabase? = null

        fun getInstance(context: Context): TrackDatabase {
            return instance ?: synchronized(this) {
                instance ?: Room.databaseBuilder(
                    context.applicationContext,
                    TrackDatabase::class.java,
                    "projectt_parental.db"
                ).build().also { instance = it }
            }
        }
    }
}
