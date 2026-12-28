package com.integrate.core

import androidx.core.content.FileProvider

/**
 * Dedicated FileProvider subclass so Manifest Merger never collides with a host app's FileProvider.
 */
class IntegrateFileProvider : FileProvider()
