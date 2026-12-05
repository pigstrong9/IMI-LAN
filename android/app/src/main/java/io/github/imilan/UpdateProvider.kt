package io.github.imilan

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

/**
 * 只读暴露 cacheDir/update 下已校验的 APK，供系统安装器通过 content:// 读取。
 *
 * 本工程刻意不引入 androidx（gradle.properties 里 useAndroidX=false），
 * 所以不用 FileProvider，只实现安装器需要的最小能力（openFile + 名字/大小）。
 * exported=false + 意图级 FLAG_GRANT_READ_URI_PERMISSION：只有拿到授权的安装器能读。
 */
class UpdateProvider : ContentProvider() {

    override fun onCreate(): Boolean = true

    override fun getType(uri: Uri): String = "application/vnd.android.package-archive"

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException("只读：$uri")
        val file = fileFor(uri) ?: throw FileNotFoundException(uri.toString())
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor? {
        val file = fileFor(uri) ?: return null
        val cols: Array<String> = projection?.map { it }?.toTypedArray()
            ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        val cursor = MatrixCursor(cols)
        val row = arrayOfNulls<Any?>(cols.size)
        cols.forEachIndexed { i, col ->
            row[i] = when (col) {
                OpenableColumns.DISPLAY_NAME -> file.name
                OpenableColumns.SIZE -> file.length()
                else -> null
            }
        }
        cursor.addRow(row)
        return cursor
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?,
    ): Int = 0

    /** 只认本应用 cacheDir/update 下的直接子文件，防路径穿越 */
    private fun fileFor(uri: Uri): File? {
        val ctx = context ?: return null
        if (uri.authority != "${ctx.packageName}.update") return null
        val dir = File(ctx.cacheDir, UpdateManager.DIR).canonicalFile
        val name = uri.lastPathSegment ?: return null
        if (name.isEmpty() || name.contains('/') || name.contains('\\')) return null
        val file = File(dir, name).canonicalFile
        return if (file.parentFile == dir && file.isFile) file else null
    }
}
